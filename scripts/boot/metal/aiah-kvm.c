#define _GNU_SOURCE
#if !defined(__linux__) || !defined(__x86_64__)
#error "aiah-kvm.c only supports Linux x86_64"
#endif

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/kvm.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#include "elf32-loader.h"

#define DEFAULT_TOKEN_BASE (62ULL * 1024ULL * 1024ULL)
#define DEFAULT_MODEL_BASE (64ULL * 1024ULL * 1024ULL)
#define DEFAULT_RAM_SIZE (3584ULL * 1024ULL * 1024ULL)
#define LOW_MEM_LIMIT (3ULL << 30)
#define HIGH_MEM_BASE 0x100000000ULL
#define MULTIBOOT_INFO_ADDR 0x9000ULL
#define MULTIBOOT_CMDLINE_ADDR 0x9100ULL
#define MULTIBOOT_CMDLINE_MAX 1024U
#define MULTIBOOT_BOOTLOADER_MAGIC 0x2badb002ULL
#define MULTIBOOT_INFO_CMDLINE 4U
#define TSS_ADDR 0xfffbd000UL
#define IDENTITY_MAP_ADDR 0xfffbc000ULL
#define MAX_VCPUS 4
#define STDOUT_BUF_CAP 256U

typedef struct {
  int id;
  int vcpu_fd;
  struct kvm_run *run;
  pthread_t thread;
} VcpuCtx;

static VcpuCtx g_vcpus[MAX_VCPUS];
static int g_num_vcpus = 1;
static atomic_int g_stop_flag = 0;
static atomic_int g_exit_code = 1;

static pthread_mutex_t g_stdout_lock = PTHREAD_MUTEX_INITIALIZER;
static char g_stdout_buf[STDOUT_BUF_CAP];
static size_t g_stdout_len = 0;

static void sigusr1_handler(int sig) {
  (void)sig;
}

static int write_all(int fd, const char *buf, size_t len) {
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, buf + off, len - off);
    if (n < 0) {
      if (errno == EINTR)
        continue;
      return -1;
    }
    off += (size_t)n;
  }
  return 0;
}

static void flush_stdout_locked(void) {
  if (g_stdout_len > 0) {
    (void)write_all(STDOUT_FILENO, g_stdout_buf, g_stdout_len);
    g_stdout_len = 0;
  }
}

static void flush_stdout(void) {
  pthread_mutex_lock(&g_stdout_lock);
  flush_stdout_locked();
  pthread_mutex_unlock(&g_stdout_lock);
}

static void append_stdout_bytes(const uint8_t *data, size_t count) {
  pthread_mutex_lock(&g_stdout_lock);
  for (size_t i = 0; i < count; i++) {
    char c = (char)data[i];
    g_stdout_buf[g_stdout_len++] = c;
    if (c == '\n' || g_stdout_len == STDOUT_BUF_CAP) {
      flush_stdout_locked();
    }
  }
  pthread_mutex_unlock(&g_stdout_lock);
}

static void request_stop(const VcpuCtx *self, int code) {
  int expected = 0;
  if (atomic_compare_exchange_strong_explicit(
          &g_stop_flag, &expected, 1, memory_order_acq_rel, memory_order_acquire)) {
    atomic_store_explicit(&g_exit_code, code, memory_order_release);
  }
  flush_stdout();
  for (int i = 0; i < g_num_vcpus; i++) {
    if (i == self->id)
      continue;
    if (g_vcpus[i].run != NULL) {
      __atomic_store_n(&g_vcpus[i].run->immediate_exit, 1, __ATOMIC_RELEASE);
    }
    pthread_kill(g_vcpus[i].thread, SIGUSR1);
  }
}

static int pread_exact(int fd, void *buf, size_t len, off_t offset) {
  uint8_t *dst = (uint8_t *)buf;
  size_t off = 0;
  while (off < len) {
    ssize_t n = pread(fd, dst + off, len - off, offset + (off_t)off);
    if (n < 0) {
      if (errno == EINTR)
        continue;
      return -1;
    }
    if (n == 0) {
      errno = EIO;
      return -1;
    }
    off += (size_t)n;
  }
  return 0;
}

static int parse_u64(const char *s, uint64_t *out) {
  if (s == NULL || *s == '\0' || *s == '-')
    return -1;
  errno = 0;
  char *end = NULL;
  unsigned long long v = strtoull(s, &end, 0);
  if (errno != 0 || end == s || *end != '\0')
    return -1;
  *out = (uint64_t)v;
  return 0;
}

static int parse_int(const char *s, int *out) {
  if (s == NULL || *s == '\0')
    return -1;
  errno = 0;
  char *end = NULL;
  long v = strtol(s, &end, 0);
  if (errno != 0 || end == s || *end != '\0' || v < INT32_MIN || v > INT32_MAX)
    return -1;
  *out = (int)v;
  return 0;
}

static int set_memory_region(int vm_fd, uint32_t slot, uint64_t gpa, uint64_t size,
                             void *hva, uint32_t flags) {
  struct kvm_userspace_memory_region region = {
      .slot = slot,
      .flags = flags,
      .guest_phys_addr = gpa,
      .memory_size = size,
      .userspace_addr = (uint64_t)(uintptr_t)hva,
  };
  if (ioctl(vm_fd, KVM_SET_USER_MEMORY_REGION, &region) < 0) {
    perror("KVM_SET_USER_MEMORY_REGION");
    return -1;
  }
  return 0;
}

static int load_elf32(const char *path, uint8_t *low_ram, uint64_t model_base,
                      uint64_t *entry_out) {
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) {
    perror("open kernel");
    return -1;
  }

  struct stat st;
  if (fstat(fd, &st) < 0) {
    perror("fstat kernel");
    close(fd);
    return -1;
  }
  if (st.st_size <= 0 || (uint64_t)st.st_size > model_base ||
      (uint64_t)st.st_size > (uint64_t)SIZE_MAX) {
    fprintf(stderr, "aiah-kvm: kernel %s size %" PRId64 " out of bounds (max %" PRIu64 ")\n",
            path, (int64_t)st.st_size, model_base);
    close(fd);
    return -1;
  }

  size_t elf_size = (size_t)st.st_size;
  uint8_t *elf_buf = (uint8_t *)malloc(elf_size);
  if (elf_buf == NULL) {
    perror("malloc kernel");
    close(fd);
    return -1;
  }
  if (pread_exact(fd, elf_buf, elf_size, 0) < 0) {
    perror("read kernel");
    free(elf_buf);
    close(fd);
    return -1;
  }
  close(fd);

  int rc = aiah_load_elf32_buffer(elf_buf, elf_size, low_ram, model_base, entry_out);
  free(elf_buf);
  if (rc < 0) {
    fprintf(stderr, "aiah-kvm: invalid ELF32 i386 kernel: %s\n", path);
    return -1;
  }
  return 0;
}

static int load_blob(const char *path, uint8_t *dst, uint64_t max_bytes,
                     int require_non_empty) {
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) {
    perror("open blob");
    return -1;
  }
  struct stat st;
  if (fstat(fd, &st) < 0) {
    perror("fstat blob");
    close(fd);
    return -1;
  }
  if (st.st_size < 0 || (require_non_empty && st.st_size == 0) ||
      (uint64_t)st.st_size > max_bytes) {
    fprintf(stderr, "aiah-kvm: file %s size %" PRId64 " out of bounds (max %" PRIu64 ")\n",
            path, (int64_t)st.st_size, max_bytes);
    close(fd);
    return -1;
  }
  if (st.st_size > 0 && pread_exact(fd, dst, (size_t)st.st_size, 0) < 0) {
    perror("read blob");
    close(fd);
    return -1;
  }
  close(fd);
  return 0;
}

static struct kvm_cpuid2 *get_supported_cpuid(int kvm_fd, size_t *alloc_size_out) {
  uint32_t cap = 256;
  for (;;) {
    size_t sz = sizeof(struct kvm_cpuid2) + (size_t)cap * sizeof(struct kvm_cpuid_entry2);
    struct kvm_cpuid2 *cpuid = (struct kvm_cpuid2 *)calloc(1, sz);
    if (cpuid == NULL) {
      perror("calloc cpuid");
      return NULL;
    }
    cpuid->nent = cap;
    if (ioctl(kvm_fd, KVM_GET_SUPPORTED_CPUID, cpuid) == 0) {
      *alloc_size_out = sz;
      return cpuid;
    }
    int err = errno;
    free(cpuid);
    if (err == E2BIG && cap < 4096) {
      cap *= 2;
      continue;
    }
    errno = err;
    perror("KVM_GET_SUPPORTED_CPUID");
    return NULL;
  }
}

static void *vcpu_loop(void *arg) {
  VcpuCtx *ctx = (VcpuCtx *)arg;
  struct kvm_run *run = ctx->run;

  while (!atomic_load_explicit(&g_stop_flag, memory_order_acquire)) {
    int rc = ioctl(ctx->vcpu_fd, KVM_RUN, 0);
    if (rc < 0) {
      if (errno == EINTR || errno == EAGAIN)
        continue;
      if (!atomic_load_explicit(&g_stop_flag, memory_order_acquire)) {
        perror("KVM_RUN");
        request_stop(ctx, 1);
      }
      break;
    }
    if (atomic_load_explicit(&g_stop_flag, memory_order_acquire))
      break;

    switch (run->exit_reason) {
    case KVM_EXIT_INTR:
      continue;

    case KVM_EXIT_IO: {
      uint8_t *io_data = (uint8_t *)run + run->io.data_offset;
      size_t io_bytes = (size_t)run->io.size * (size_t)run->io.count;
      if (run->io.port == 0x3fd && run->io.direction == KVM_EXIT_IO_IN) {
        if (io_bytes > 0) {
          memset(io_data, 0, io_bytes);
          io_data[0] = 0x60;
        }
      } else if (run->io.port == 0x3f8 && run->io.direction == KVM_EXIT_IO_OUT) {
        if (io_bytes > 0) {
          append_stdout_bytes(io_data, io_bytes);
        }
      } else if (run->io.port == 0xf4 && run->io.direction == KVM_EXIT_IO_OUT) {
        uint32_t status = 0;
        size_t copy_bytes = run->io.size < sizeof(status) ? run->io.size : sizeof(status);
        if (copy_bytes > 0) {
          memcpy(&status, io_data, copy_bytes);
        }
        int code = (int)(((status & 0x7fu) << 1) | 1u);
        request_stop(ctx, code);
        return NULL;
      } else if (run->io.direction == KVM_EXIT_IO_IN && io_bytes > 0) {
        memset(io_data, 0, io_bytes);
      }
      break;
    }

    case KVM_EXIT_HLT:
    case KVM_EXIT_SHUTDOWN:
      if (!atomic_load_explicit(&g_stop_flag, memory_order_acquire)) {
        fprintf(stderr, "aiah-kvm: unexpected vcpu %d exit (%s)\n", ctx->id,
                run->exit_reason == KVM_EXIT_HLT ? "HLT" : "SHUTDOWN");
        request_stop(ctx, 1);
      }
      return NULL;

    default:
      if (!atomic_load_explicit(&g_stop_flag, memory_order_acquire)) {
        fprintf(stderr, "aiah-kvm: unexpected vcpu %d exit reason %u\n", ctx->id,
                run->exit_reason);
        request_stop(ctx, 1);
      }
      return NULL;
    }
  }
  return NULL;
}

int main(int argc, char **argv) {
  const char *kernel_path = NULL;
  const char *tokens_path = NULL;
  const char *tail_path = NULL;
  const char *sampler_file = NULL;
  const char *high_ram_file = NULL;
  const char *cmdline = "";
  uint64_t token_base = DEFAULT_TOKEN_BASE;
  uint64_t model_base = DEFAULT_MODEL_BASE;
  uint64_t mapped_bytes = 0;
  uint64_t ram_size = DEFAULT_RAM_SIZE;
  int model_fd = -1;
  int vcpus = 1;

  for (int i = 1; i < argc; i++) {
    const char *arg = argv[i];
    if (i + 1 >= argc) {
      fprintf(stderr, "aiah-kvm: missing value for %s\n", arg);
      return 1;
    }
    const char *val = argv[++i];
    if (strcmp(arg, "--kernel") == 0) {
      kernel_path = val;
    } else if (strcmp(arg, "--tokens") == 0) {
      tokens_path = val;
    } else if (strcmp(arg, "--token-base") == 0) {
      if (parse_u64(val, &token_base) < 0) {
        fprintf(stderr, "aiah-kvm: invalid --token-base: %s\n", val);
        return 1;
      }
    } else if (strcmp(arg, "--model-fd") == 0) {
      if (parse_int(val, &model_fd) < 0 || model_fd < 0) {
        fprintf(stderr, "aiah-kvm: invalid --model-fd: %s\n", val);
        return 1;
      }
    } else if (strcmp(arg, "--model-base") == 0) {
      if (parse_u64(val, &model_base) < 0) {
        fprintf(stderr, "aiah-kvm: invalid --model-base: %s\n", val);
        return 1;
      }
    } else if (strcmp(arg, "--mapped-bytes") == 0) {
      if (parse_u64(val, &mapped_bytes) < 0) {
        fprintf(stderr, "aiah-kvm: invalid --mapped-bytes: %s\n", val);
        return 1;
      }
    } else if (strcmp(arg, "--tail") == 0) {
      tail_path = val;
    } else if (strcmp(arg, "--ram-size") == 0) {
      if (parse_u64(val, &ram_size) < 0) {
        fprintf(stderr, "aiah-kvm: invalid --ram-size: %s\n", val);
        return 1;
      }
    } else if (strcmp(arg, "--sampler-file") == 0) {
      sampler_file = val;
    } else if (strcmp(arg, "--high-ram-file") == 0) {
      high_ram_file = val;
    } else if (strcmp(arg, "--vcpus") == 0) {
      if (parse_int(val, &vcpus) < 0 || vcpus < 1 || vcpus > MAX_VCPUS) {
        fprintf(stderr, "aiah-kvm: --vcpus must be 1..%d\n", MAX_VCPUS);
        return 1;
      }
    } else if (strcmp(arg, "--cmdline") == 0) {
      cmdline = val;
    } else {
      fprintf(stderr, "aiah-kvm: unknown option %s\n", arg);
      return 1;
    }
  }

  if (kernel_path == NULL || tokens_path == NULL || model_fd < 0 || mapped_bytes == 0) {
    fprintf(stderr, "aiah-kvm: --kernel, --tokens, --model-fd, and --mapped-bytes are required\n");
    return 1;
  }
  if (model_base == 0 || (model_base & 0xfffULL) != 0 || (mapped_bytes & 0xfffULL) != 0 ||
      token_base >= model_base || ram_size <= LOW_MEM_LIMIT ||
      model_base + mapped_bytes >= LOW_MEM_LIMIT) {
    fprintf(stderr, "aiah-kvm: invalid memory layout parameters\n");
    return 1;
  }

  uint64_t low_high_bytes = LOW_MEM_LIMIT - (model_base + mapped_bytes);
  uint64_t above_4g_bytes = ram_size - LOW_MEM_LIMIT;
  if ((low_high_bytes & 0xfffULL) != 0 || (above_4g_bytes & 0xfffULL) != 0) {
    fprintf(stderr, "aiah-kvm: high RAM regions must be page-aligned\n");
    return 1;
  }

  size_t cmdline_len = strlen(cmdline) + 1;
  if (cmdline_len > MULTIBOOT_CMDLINE_MAX ||
      MULTIBOOT_CMDLINE_ADDR + cmdline_len > model_base) {
    fprintf(stderr, "aiah-kvm: cmdline too long\n");
    return 1;
  }

  int kvm_fd = open("/dev/kvm", O_RDWR | O_CLOEXEC);
  if (kvm_fd < 0) {
    perror("open /dev/kvm");
    return 1;
  }
  int api_version = ioctl(kvm_fd, KVM_GET_API_VERSION, 0);
  if (api_version != KVM_API_VERSION) {
    fprintf(stderr, "aiah-kvm: unsupported KVM API version %d\n", api_version);
    return 1;
  }
  int vcpu_mmap_size = ioctl(kvm_fd, KVM_GET_VCPU_MMAP_SIZE, 0);
  if (vcpu_mmap_size < (int)sizeof(struct kvm_run)) {
    perror("KVM_GET_VCPU_MMAP_SIZE");
    return 1;
  }

  int vm_fd = ioctl(kvm_fd, KVM_CREATE_VM, 0UL);
  if (vm_fd < 0) {
    perror("KVM_CREATE_VM");
    return 1;
  }

  if (ioctl(vm_fd, KVM_SET_TSS_ADDR, TSS_ADDR) < 0) {
    perror("KVM_SET_TSS_ADDR");
    return 1;
  }
  uint64_t id_addr = IDENTITY_MAP_ADDR;
  if (ioctl(vm_fd, KVM_SET_IDENTITY_MAP_ADDR, &id_addr) < 0) {
    perror("KVM_SET_IDENTITY_MAP_ADDR");
    return 1;
  }
  if (ioctl(vm_fd, KVM_CREATE_IRQCHIP, 0) < 0) {
    perror("KVM_CREATE_IRQCHIP");
    return 1;
  }

  uint8_t *low_ram = NULL;
  if (sampler_file != NULL) {
    int sfd = open(sampler_file, O_RDWR | O_CLOEXEC);
    if (sfd < 0) {
      perror("open --sampler-file");
      return 1;
    }
    struct stat st;
    if (fstat(sfd, &st) < 0 || st.st_size < 0 || (uint64_t)st.st_size < model_base) {
      fprintf(stderr, "aiah-kvm: --sampler-file smaller than model_base\n");
      close(sfd);
      return 1;
    }
    low_ram = mmap(NULL, (size_t)model_base, PROT_READ | PROT_WRITE, MAP_SHARED, sfd, 0);
    close(sfd);
  } else {
    low_ram = mmap(NULL, (size_t)model_base, PROT_READ | PROT_WRITE,
                   MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  }
  if (low_ram == MAP_FAILED) {
    perror("mmap low_ram");
    return 1;
  }
  if (madvise(low_ram, (size_t)model_base, MADV_HUGEPAGE) < 0) {
    /* Best-effort THP hint. */
  }
  if (set_memory_region(vm_fd, 0, 0, model_base, low_ram, 0) < 0)
    return 1;

  struct stat model_st;
  if (fstat(model_fd, &model_st) < 0 || model_st.st_size < 0 ||
      (uint64_t)model_st.st_size < mapped_bytes) {
    fprintf(stderr, "aiah-kvm: model fd smaller than --mapped-bytes\n");
    return 1;
  }
  void *model_ptr = mmap(NULL, (size_t)mapped_bytes, PROT_READ, MAP_SHARED, model_fd, 0);
  if (model_ptr == MAP_FAILED) {
    perror("mmap model");
    return 1;
  }
#ifdef MADV_HUGEPAGE
  (void)madvise(model_ptr, (size_t)mapped_bytes, MADV_HUGEPAGE);
#endif
  if (set_memory_region(vm_fd, 1, model_base, mapped_bytes, model_ptr, KVM_MEM_READONLY) < 0)
    return 1;

  uint8_t *slot2_ptr = NULL;
  void *slot3_ptr = NULL;
  if (high_ram_file != NULL) {
    int hfd = open(high_ram_file, O_RDWR | O_CLOEXEC);
    if (hfd < 0) {
      perror("open --high-ram-file");
      return 1;
    }
    struct stat st;
    if (fstat(hfd, &st) < 0 || st.st_size < 0 ||
        (uint64_t)st.st_size < low_high_bytes + above_4g_bytes) {
      fprintf(stderr, "aiah-kvm: --high-ram-file smaller than high RAM\n");
      close(hfd);
      return 1;
    }
    slot2_ptr = mmap(NULL, (size_t)low_high_bytes, PROT_READ | PROT_WRITE, MAP_SHARED, hfd, 0);
    slot3_ptr = mmap(NULL, (size_t)above_4g_bytes, PROT_READ | PROT_WRITE, MAP_SHARED, hfd,
                     (off_t)low_high_bytes);
    close(hfd);
  } else {
    slot2_ptr = mmap(NULL, (size_t)low_high_bytes, PROT_READ | PROT_WRITE,
                     MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    slot3_ptr = mmap(NULL, (size_t)above_4g_bytes, PROT_READ | PROT_WRITE,
                     MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  }
  if (slot2_ptr == MAP_FAILED || slot3_ptr == MAP_FAILED) {
    perror("mmap high RAM");
    return 1;
  }
#ifdef MADV_HUGEPAGE
  (void)madvise(slot2_ptr, (size_t)low_high_bytes, MADV_HUGEPAGE);
  (void)madvise(slot3_ptr, (size_t)above_4g_bytes, MADV_HUGEPAGE);
#endif
  if (set_memory_region(vm_fd, 2, model_base + mapped_bytes, low_high_bytes, slot2_ptr, 0) < 0)
    return 1;
  if (set_memory_region(vm_fd, 3, HIGH_MEM_BASE, above_4g_bytes, slot3_ptr, 0) < 0)
    return 1;

  uint64_t entry = 0;
  if (load_elf32(kernel_path, low_ram, model_base, &entry) < 0)
    return 1;
  if (load_blob(tokens_path, low_ram + token_base, model_base - token_base, 1) < 0)
    return 1;
  if (tail_path != NULL && load_blob(tail_path, slot2_ptr, low_high_bytes, 0) < 0)
    return 1;

  memset(low_ram + MULTIBOOT_INFO_ADDR, 0, 128);
  memcpy(low_ram + MULTIBOOT_CMDLINE_ADDR, cmdline, cmdline_len);
  uint32_t *mb = (uint32_t *)(void *)(low_ram + MULTIBOOT_INFO_ADDR);
  mb[0] = MULTIBOOT_INFO_CMDLINE;
  mb[4] = (uint32_t)MULTIBOOT_CMDLINE_ADDR;

  size_t cpuid_alloc_size = 0;
  struct kvm_cpuid2 *supported_cpuid = get_supported_cpuid(kvm_fd, &cpuid_alloc_size);
  if (supported_cpuid == NULL)
    return 1;
  struct kvm_cpuid2 *vcpu_cpuid = (struct kvm_cpuid2 *)malloc(cpuid_alloc_size);
  if (vcpu_cpuid == NULL) {
    perror("malloc vcpu_cpuid");
    free(supported_cpuid);
    return 1;
  }

  uint8_t sigmask_buf[sizeof(struct kvm_signal_mask) + sizeof(uint64_t)];
  memset(sigmask_buf, 0, sizeof(sigmask_buf));
  struct kvm_signal_mask *sigmask = (struct kvm_signal_mask *)sigmask_buf;
  sigmask->len = sizeof(uint64_t);

  g_num_vcpus = vcpus;
  for (int i = 0; i < vcpus; i++) {
    int vcpu_fd = ioctl(vm_fd, KVM_CREATE_VCPU, (unsigned long)i);
    if (vcpu_fd < 0) {
      perror("KVM_CREATE_VCPU");
      return 1;
    }
    struct kvm_run *run = mmap(NULL, (size_t)vcpu_mmap_size, PROT_READ | PROT_WRITE,
                               MAP_SHARED, vcpu_fd, 0);
    if (run == MAP_FAILED) {
      perror("mmap kvm_run");
      return 1;
    }
    g_vcpus[i].id = i;
    g_vcpus[i].vcpu_fd = vcpu_fd;
    g_vcpus[i].run = run;

    memcpy(vcpu_cpuid, supported_cpuid, cpuid_alloc_size);
    for (uint32_t j = 0; j < vcpu_cpuid->nent; j++) {
      struct kvm_cpuid_entry2 *e = &vcpu_cpuid->entries[j];
      if (e->function == 0x1U) {
        e->ebx = (e->ebx & 0x0000ffffU) | ((uint32_t)i << 24) | ((uint32_t)vcpus << 16);
      } else if (e->function == 0xbU || e->function == 0x1fU) {
        e->edx = (uint32_t)i;
      }
    }
    if (ioctl(vcpu_fd, KVM_SET_CPUID2, vcpu_cpuid) < 0) {
      perror("KVM_SET_CPUID2");
      return 1;
    }
    if (ioctl(vcpu_fd, KVM_SET_SIGNAL_MASK, sigmask) < 0) {
      perror("KVM_SET_SIGNAL_MASK");
      return 1;
    }

    if (i == 0) {
      struct kvm_sregs sregs;
      if (ioctl(vcpu_fd, KVM_GET_SREGS, &sregs) < 0) {
        perror("KVM_GET_SREGS");
        return 1;
      }
      sregs.cr0 = 0x31ULL;
      sregs.tr = (struct kvm_segment){
          .base = 0,
          .limit = 0xffffU,
          .selector = 0x18,
          .type = 0xb,
          .present = 1,
          .dpl = 0,
          .db = 0,
          .s = 0,
          .l = 0,
          .g = 0,
          .avl = 0,
          .unusable = 0,
      };
      sregs.ldt = (struct kvm_segment){
          .base = 0,
          .limit = 0,
          .selector = 0,
          .type = 0x2,
          .present = 0,
          .unusable = 1,
      };
      sregs.cs = (struct kvm_segment){
          .base = 0,
          .limit = 0xffffffffU,
          .selector = 0x08,
          .type = 0xb,
          .present = 1,
          .dpl = 0,
          .db = 1,
          .s = 1,
          .l = 0,
          .g = 1,
          .avl = 0,
          .unusable = 0,
      };
      struct kvm_segment data_seg = {
          .base = 0,
          .limit = 0xffffffffU,
          .selector = 0x10,
          .type = 0x3,
          .present = 1,
          .dpl = 0,
          .db = 1,
          .s = 1,
          .l = 0,
          .g = 1,
          .avl = 0,
          .unusable = 0,
      };
      sregs.ds = data_seg;
      sregs.es = data_seg;
      sregs.fs = data_seg;
      sregs.gs = data_seg;
      sregs.ss = data_seg;
      if (ioctl(vcpu_fd, KVM_SET_SREGS, &sregs) < 0) {
        perror("KVM_SET_SREGS");
        return 1;
      }

      struct kvm_regs regs;
      if (ioctl(vcpu_fd, KVM_GET_REGS, &regs) < 0) {
        perror("KVM_GET_REGS");
        return 1;
      }
      memset(&regs, 0, sizeof(regs));
      regs.rip = entry;
      regs.rax = MULTIBOOT_BOOTLOADER_MAGIC;
      regs.rbx = MULTIBOOT_INFO_ADDR;
      regs.rflags = 0x2ULL;
      if (ioctl(vcpu_fd, KVM_SET_REGS, &regs) < 0) {
        perror("KVM_SET_REGS");
        return 1;
      }
    } else {
      struct kvm_mp_state mp = {
          .mp_state = KVM_MP_STATE_UNINITIALIZED,
      };
      if (ioctl(vcpu_fd, KVM_SET_MP_STATE, &mp) < 0) {
        perror("KVM_SET_MP_STATE");
        return 1;
      }
    }
  }

  free(vcpu_cpuid);
  free(supported_cpuid);

  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = sigusr1_handler;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = 0;
  if (sigaction(SIGUSR1, &sa, NULL) < 0) {
    perror("sigaction");
    return 1;
  }

  sigset_t usr1_set;
  sigemptyset(&usr1_set);
  sigaddset(&usr1_set, SIGUSR1);
  if (pthread_sigmask(SIG_BLOCK, &usr1_set, NULL) != 0) {
    perror("pthread_sigmask");
    return 1;
  }

  g_vcpus[0].thread = pthread_self();
  int started_aps = 0;
  for (int i = 1; i < vcpus; i++) {
    int rc = pthread_create(&g_vcpus[i].thread, NULL, vcpu_loop, &g_vcpus[i]);
    if (rc != 0) {
      errno = rc;
      perror("pthread_create");
      atomic_store_explicit(&g_stop_flag, 1, memory_order_release);
      for (int j = 1; j <= started_aps; j++) {
        __atomic_store_n(&g_vcpus[j].run->immediate_exit, 1, __ATOMIC_RELEASE);
        pthread_kill(g_vcpus[j].thread, SIGUSR1);
      }
      for (int j = 1; j <= started_aps; j++) {
        pthread_join(g_vcpus[j].thread, NULL);
      }
      return 1;
    }
    started_aps++;
  }

  (void)vcpu_loop(&g_vcpus[0]);

  for (int i = 1; i < vcpus; i++) {
    pthread_join(g_vcpus[i].thread, NULL);
  }
  flush_stdout();
  return atomic_load_explicit(&g_exit_code, memory_order_acquire);
}
