#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "elf32-loader.h"

#define FUZZ_MODEL_BASE (1ULL * 1024ULL * 1024ULL)

static uint8_t g_low_ram[FUZZ_MODEL_BASE];

#ifdef AIAH_LIBFUZZER

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size) {
  uint64_t entry = 0;
  int rc = aiah_load_elf32_buffer(data, size, g_low_ram, FUZZ_MODEL_BASE, &entry);
  if (rc == 0 && entry >= FUZZ_MODEL_BASE) {
    abort();
  }
  return 0;
}

#else

#define CHECK(cond)                                                               \
  do {                                                                            \
    if (!(cond)) {                                                                \
      fprintf(stderr, "fuzz-kvm-elf: assertion failed at line %d: %s\n",          \
              __LINE__, #cond);                                                   \
      exit(1);                                                                    \
    }                                                                             \
  } while (0)

static void write_le16(uint8_t *p, uint16_t v) {
  p[0] = (uint8_t)(v & 0xffU);
  p[1] = (uint8_t)((v >> 8) & 0xffU);
}

static void write_le32(uint8_t *p, uint32_t v) {
  p[0] = (uint8_t)(v & 0xffU);
  p[1] = (uint8_t)((v >> 8) & 0xffU);
  p[2] = (uint8_t)((v >> 16) & 0xffU);
  p[3] = (uint8_t)((v >> 24) & 0xffU);
}

static void encode_ehdr(uint8_t *buf, uint32_t entry, uint32_t phoff, uint16_t phnum) {
  memset(buf, 0, AIAH_ELF32_EHDR_SIZE);
  buf[0] = AIAH_ELFMAG0;
  buf[1] = AIAH_ELFMAG1;
  buf[2] = AIAH_ELFMAG2;
  buf[3] = AIAH_ELFMAG3;
  buf[AIAH_EI_CLASS] = AIAH_ELFCLASS32;
  buf[AIAH_EI_DATA] = AIAH_ELFDATA2LSB;
  buf[6] = 1U;
  write_le16(buf + 16, AIAH_ET_EXEC);
  write_le16(buf + 18, AIAH_EM_386);
  write_le32(buf + 20, 1U);
  write_le32(buf + 24, entry);
  write_le32(buf + 28, phoff);
  write_le16(buf + 40, AIAH_ELF32_EHDR_SIZE);
  write_le16(buf + 42, AIAH_ELF32_PHDR_SIZE);
  write_le16(buf + 44, phnum);
}

static void encode_phdr(uint8_t *buf, uint32_t type, uint32_t offset, uint32_t paddr,
                        uint32_t filesz, uint32_t memsz) {
  memset(buf, 0, AIAH_ELF32_PHDR_SIZE);
  write_le32(buf + 0, type);
  write_le32(buf + 4, offset);
  write_le32(buf + 8, paddr);
  write_le32(buf + 12, paddr);
  write_le32(buf + 16, filesz);
  write_le32(buf + 20, memsz);
  write_le32(buf + 24, 7U);
  write_le32(buf + 28, 0x1000U);
}

static size_t build_sample_elf(uint8_t *buf, size_t cap) {
  const uint32_t phoff = AIAH_ELF32_EHDR_SIZE;
  const uint16_t phnum = 3U;
  const uint32_t seg0_off = 128U + phnum * AIAH_ELF32_PHDR_SIZE;
  const uint32_t seg0_len = 64U;
  const uint32_t seg1_off = seg0_off + seg0_len;
  const uint32_t seg1_len = 48U;
  const size_t total = (size_t)seg1_off + (size_t)seg1_len;
  CHECK(total <= cap);

  memset(buf, 0, total);
  encode_ehdr(buf, 0x10000U, phoff, phnum);
  /* Segment 0: valid PT_LOAD with BSS tail. */
  encode_phdr(buf + phoff, AIAH_PT_LOAD, seg0_off, 0x10000U, seg0_len, seg0_len + 32U);
  /* Segment 1: non-PT_LOAD segment with out-of-range fields that must be ignored. */
  encode_phdr(buf + phoff + AIAH_ELF32_PHDR_SIZE, 4U, 0xffffffffU, 0xffffffffU,
              0xffffffffU, 0x100U);
  /* Segment 2: second valid PT_LOAD. */
  encode_phdr(buf + phoff + 2U * AIAH_ELF32_PHDR_SIZE, AIAH_PT_LOAD, seg1_off,
              0x20000U, seg1_len, seg1_len);

  for (uint32_t i = 0; i < seg0_len; i++) {
    buf[seg0_off + i] = (uint8_t)(0x10U + i);
  }
  for (uint32_t i = 0; i < seg1_len; i++) {
    buf[seg1_off + i] = (uint8_t)(0x80U + i);
  }
  return total;
}

static void run_unit_tests(void) {
  uint8_t elf[1024];
  size_t elf_len = build_sample_elf(elf, sizeof(elf));
  uint64_t entry = 0;

  /* 1. Valid multi-segment round-trip + BSS zeroing. */
  memset(g_low_ram, 0xaa, sizeof(g_low_ram));
  CHECK(aiah_load_elf32_buffer(elf, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == 0);
  CHECK(entry == 0x10000U);
  for (size_t i = 0; i < 64U; i++) {
    CHECK(g_low_ram[0x10000U + i] == (uint8_t)(0x10U + i));
  }
  for (size_t i = 64U; i < 96U; i++) {
    CHECK(g_low_ram[0x10000U + i] == 0U);
  }
  for (size_t i = 0; i < 48U; i++) {
    CHECK(g_low_ram[0x20000U + i] == (uint8_t)(0x80U + i));
  }
  CHECK(g_low_ram[0x0ffffU] == 0xaaU);

  /* 2. Exact boundary valid case. */
  uint8_t boundary[AIAH_ELF32_EHDR_SIZE + AIAH_ELF32_PHDR_SIZE + 16U];
  memset(boundary, 0x55, sizeof(boundary));
  encode_ehdr(boundary, (uint32_t)(FUZZ_MODEL_BASE - 1ULL), AIAH_ELF32_EHDR_SIZE, 1U);
  encode_phdr(boundary + AIAH_ELF32_EHDR_SIZE, AIAH_PT_LOAD,
              AIAH_ELF32_EHDR_SIZE + AIAH_ELF32_PHDR_SIZE,
              (uint32_t)(FUZZ_MODEL_BASE - 16ULL), 16U, 16U);
  CHECK(aiah_load_elf32_buffer(boundary, sizeof(boundary), g_low_ram,
                               FUZZ_MODEL_BASE, &entry) == 0);
  CHECK(entry == FUZZ_MODEL_BASE - 1ULL);
  for (size_t i = 0; i < 16U; i++) {
    CHECK(g_low_ram[FUZZ_MODEL_BASE - 16ULL + i] == 0x55U);
  }

  /* 3. Null and truncated inputs. */
  CHECK(aiah_load_elf32_buffer(NULL, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);
  CHECK(aiah_load_elf32_buffer(elf, elf_len, NULL, FUZZ_MODEL_BASE, &entry) == -1);
  CHECK(aiah_load_elf32_buffer(elf, elf_len, g_low_ram, FUZZ_MODEL_BASE, NULL) == -1);
  CHECK(aiah_load_elf32_buffer(elf, 0, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);
  CHECK(aiah_load_elf32_buffer(elf, AIAH_ELF32_EHDR_SIZE - 1U, g_low_ram,
                               FUZZ_MODEL_BASE, &entry) == -1);

  /* 4. Header field rejections. */
  uint8_t bad[1024];
  memcpy(bad, elf, elf_len);
  bad[0] = 0x00U;
  CHECK(aiah_load_elf32_buffer(bad, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);

  memcpy(bad, elf, elf_len);
  bad[AIAH_EI_CLASS] = 2U; /* ELFCLASS64 */
  CHECK(aiah_load_elf32_buffer(bad, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);

  memcpy(bad, elf, elf_len);
  bad[AIAH_EI_DATA] = 2U; /* ELFDATA2MSB */
  CHECK(aiah_load_elf32_buffer(bad, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);

  memcpy(bad, elf, elf_len);
  write_le16(bad + 16, 3U); /* ET_DYN */
  CHECK(aiah_load_elf32_buffer(bad, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);

  memcpy(bad, elf, elf_len);
  write_le16(bad + 18, 62U); /* EM_X86_64 */
  CHECK(aiah_load_elf32_buffer(bad, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);

  memcpy(bad, elf, elf_len);
  write_le16(bad + 42, 30U); /* wrong e_phentsize */
  CHECK(aiah_load_elf32_buffer(bad, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);

  memcpy(bad, elf, elf_len);
  write_le16(bad + 44, 0U); /* e_phnum == 0 */
  CHECK(aiah_load_elf32_buffer(bad, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);

  memcpy(bad, elf, elf_len);
  write_le32(bad + 24, (uint32_t)FUZZ_MODEL_BASE); /* e_entry == model_base */
  CHECK(aiah_load_elf32_buffer(bad, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);

  /* 5. Overflow / bounds checks on phdr table and segments + atomic failure. */
  memcpy(bad, elf, elf_len);
  write_le32(bad + 28, 0xfffffff0U); /* e_phoff wraparound */
  write_le16(bad + 44, 1U);
  CHECK(aiah_load_elf32_buffer(bad, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);

  memcpy(bad, elf, elf_len);
  write_le16(bad + 44, 0xffffU); /* ph_bytes exceeds elf_len */
  CHECK(aiah_load_elf32_buffer(bad, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);

  /* Segment 0 valid, segment 2 invalid: verify g_low_ram is untouched. */
  memcpy(bad, elf, elf_len);
  write_le32(bad + AIAH_ELF32_EHDR_SIZE + 2U * AIAH_ELF32_PHDR_SIZE + 20U,
             4U); /* p_memsz < p_filesz */
  memset(g_low_ram, 0xcc, sizeof(g_low_ram));
  CHECK(aiah_load_elf32_buffer(bad, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);
  CHECK(g_low_ram[0x10000U] == 0xccU);

  memcpy(bad, elf, elf_len);
  write_le32(bad + AIAH_ELF32_EHDR_SIZE + 4U, 0xfffffff0U); /* p_offset wraparound */
  CHECK(aiah_load_elf32_buffer(bad, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);

  memcpy(bad, elf, elf_len);
  write_le32(bad + AIAH_ELF32_EHDR_SIZE + 16U, (uint32_t)elf_len); /* p_filesz past EOF */
  CHECK(aiah_load_elf32_buffer(bad, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);

  memcpy(bad, elf, elf_len);
  write_le32(bad + AIAH_ELF32_EHDR_SIZE + 12U, 0xfffffff0U); /* p_paddr wraparound */
  write_le32(bad + AIAH_ELF32_EHDR_SIZE + 20U, 0x100U);
  CHECK(aiah_load_elf32_buffer(bad, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);

  memcpy(bad, elf, elf_len);
  write_le32(bad + AIAH_ELF32_EHDR_SIZE + 12U,
             (uint32_t)(FUZZ_MODEL_BASE - 8ULL)); /* p_paddr + p_memsz == model_base + 88 */
  CHECK(aiah_load_elf32_buffer(bad, elf_len, g_low_ram, FUZZ_MODEL_BASE, &entry) == -1);
}

static uint64_t xorshift64(uint64_t *state) {
  uint64_t x = *state;
  x ^= x << 13;
  x ^= x >> 7;
  x ^= x << 17;
  *state = x;
  return x;
}

int main(void) {
  run_unit_tests();

  uint8_t base_elf[1024];
  size_t base_len = build_sample_elf(base_elf, sizeof(base_elf));
  uint8_t work[4096];
  uint64_t rng = 0x9e3779b97f4a7c15ULL;

  const unsigned total_cases = 20000U;
  unsigned accepted = 0U;

  for (unsigned iter = 0; iter < total_cases; iter++) {
    size_t len = 0;
    uint64_t mode = xorshift64(&rng) % 4ULL;

    if (mode == 0ULL) {
      /* Completely random bytes. */
      len = (size_t)(xorshift64(&rng) % (sizeof(work) + 1U));
      for (size_t i = 0; i < len; i++) {
        work[i] = (uint8_t)(xorshift64(&rng) & 0xffU);
      }
    } else if (mode == 1ULL) {
      /* Mutated valid ELF32 (truncation/extension + random byte flips). */
      memcpy(work, base_elf, base_len);
      len = base_len;
      if ((xorshift64(&rng) & 3ULL) == 0ULL) {
        len = (size_t)(xorshift64(&rng) % (sizeof(work) + 1U));
        if (len > base_len) {
          for (size_t i = base_len; i < len; i++) {
            work[i] = (uint8_t)(xorshift64(&rng) & 0xffU);
          }
        }
      }
      if (len > 0U) {
        size_t flips = 1U + (size_t)(xorshift64(&rng) % 16U);
        for (size_t f = 0; f < flips; f++) {
          size_t idx = (size_t)(xorshift64(&rng) % len);
          work[idx] ^= (uint8_t)(1U + (xorshift64(&rng) % 255U));
        }
      }
    } else if (mode == 2ULL) {
      /* Targeted structural header/phdr mutations on a valid ELF32. */
      memcpy(work, base_elf, base_len);
      len = base_len;
      static const uint32_t edge32[] = {
          0U, 1U, 52U, 0xfffU, 0x10000U, (uint32_t)(FUZZ_MODEL_BASE - 1ULL),
          (uint32_t)FUZZ_MODEL_BASE, 0x7fffffffU, 0x80000000U, 0xfffffff0U,
          0xffffffffU};
      size_t field = (size_t)(xorshift64(&rng) % 8U);
      uint32_t val = edge32[xorshift64(&rng) % (sizeof(edge32) / sizeof(edge32[0]))];
      if (field == 0U) {
        write_le32(work + 24, val); /* e_entry */
      } else if (field == 1U) {
        write_le32(work + 28, val); /* e_phoff */
      } else if (field == 2U) {
        write_le16(work + 44, (uint16_t)val); /* e_phnum */
      } else {
        size_t ph_idx = (size_t)(xorshift64(&rng) % 3U);
        size_t ph_off = AIAH_ELF32_EHDR_SIZE + ph_idx * AIAH_ELF32_PHDR_SIZE;
        size_t pfield = (field - 3U) % 5U;
        if (pfield == 0U) {
          write_le32(work + ph_off + 0U, val); /* p_type */
        } else if (pfield == 1U) {
          write_le32(work + ph_off + 4U, val); /* p_offset */
        } else if (pfield == 2U) {
          write_le32(work + ph_off + 12U, val); /* p_paddr */
        } else if (pfield == 3U) {
          write_le32(work + ph_off + 16U, val); /* p_filesz */
        } else {
          write_le32(work + ph_off + 20U, val); /* p_memsz */
        }
      }
    } else {
      /* Valid ELF32 with randomized valid segment offsets/sizes/entry. */
      uint32_t paddr = (uint32_t)(xorshift64(&rng) % (FUZZ_MODEL_BASE - 256ULL));
      uint32_t filesz = (uint32_t)(xorshift64(&rng) % 256ULL);
      uint32_t memsz = filesz + (uint32_t)(xorshift64(&rng) % 128ULL);
      if ((uint64_t)paddr + (uint64_t)memsz > FUZZ_MODEL_BASE) {
        memsz = (uint32_t)(FUZZ_MODEL_BASE - (uint64_t)paddr);
        if (filesz > memsz) {
          filesz = memsz;
        }
      }
      uint32_t data_off = AIAH_ELF32_EHDR_SIZE + AIAH_ELF32_PHDR_SIZE;
      len = (size_t)data_off + (size_t)filesz;
      memset(work, 0, len);
      encode_ehdr(work, paddr, AIAH_ELF32_EHDR_SIZE, 1U);
      encode_phdr(work + AIAH_ELF32_EHDR_SIZE, AIAH_PT_LOAD, data_off, paddr, filesz, memsz);
      for (uint32_t i = 0; i < filesz; i++) {
        work[data_off + i] = (uint8_t)(xorshift64(&rng) & 0xffU);
      }
    }

    uint64_t entry = 0;
    int rc = aiah_load_elf32_buffer(work, len, g_low_ram, FUZZ_MODEL_BASE, &entry);
    if (rc == 0) {
      CHECK(entry < FUZZ_MODEL_BASE);
      accepted++;
    }
  }

  printf("fuzz-kvm-elf: ok (%u cases, %u accepted)\n", total_cases, accepted);
  return 0;
}

#endif
