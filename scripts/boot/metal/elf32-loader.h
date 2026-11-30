#ifndef AIAH_ELF32_LOADER_H
#define AIAH_ELF32_LOADER_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define AIAH_ELFMAG0 0x7fU
#define AIAH_ELFMAG1 ((uint8_t)'E')
#define AIAH_ELFMAG2 ((uint8_t)'L')
#define AIAH_ELFMAG3 ((uint8_t)'F')
#define AIAH_EI_CLASS 4U
#define AIAH_EI_DATA 5U
#define AIAH_ELFCLASS32 1U
#define AIAH_ELFDATA2LSB 1U
#define AIAH_ET_EXEC 2U
#define AIAH_EM_386 3U
#define AIAH_PT_LOAD 1U

#define AIAH_ELF32_EHDR_SIZE 52U
#define AIAH_ELF32_PHDR_SIZE 32U

typedef struct {
  uint8_t e_ident[16];
  uint16_t e_type;
  uint16_t e_machine;
  uint32_t e_version;
  uint32_t e_entry;
  uint32_t e_phoff;
  uint32_t e_shoff;
  uint32_t e_flags;
  uint16_t e_ehsize;
  uint16_t e_phentsize;
  uint16_t e_phnum;
  uint16_t e_shentsize;
  uint16_t e_shnum;
  uint16_t e_shstrndx;
} AiahElf32Ehdr;

typedef struct {
  uint32_t p_type;
  uint32_t p_offset;
  uint32_t p_vaddr;
  uint32_t p_paddr;
  uint32_t p_filesz;
  uint32_t p_memsz;
  uint32_t p_flags;
  uint32_t p_align;
} AiahElf32Phdr;

static inline uint16_t aiah_read_le16(const uint8_t *p) {
  return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
}

static inline uint32_t aiah_read_le32(const uint8_t *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) |
         ((uint32_t)p[3] << 24);
}

static inline void aiah_decode_elf32_ehdr(const uint8_t *buf, AiahElf32Ehdr *out) {
  memcpy(out->e_ident, buf, sizeof(out->e_ident));
  out->e_type = aiah_read_le16(buf + 16);
  out->e_machine = aiah_read_le16(buf + 18);
  out->e_version = aiah_read_le32(buf + 20);
  out->e_entry = aiah_read_le32(buf + 24);
  out->e_phoff = aiah_read_le32(buf + 28);
  out->e_shoff = aiah_read_le32(buf + 32);
  out->e_flags = aiah_read_le32(buf + 36);
  out->e_ehsize = aiah_read_le16(buf + 40);
  out->e_phentsize = aiah_read_le16(buf + 42);
  out->e_phnum = aiah_read_le16(buf + 44);
  out->e_shentsize = aiah_read_le16(buf + 46);
  out->e_shnum = aiah_read_le16(buf + 48);
  out->e_shstrndx = aiah_read_le16(buf + 50);
}

static inline void aiah_decode_elf32_phdr(const uint8_t *buf, AiahElf32Phdr *out) {
  out->p_type = aiah_read_le32(buf + 0);
  out->p_offset = aiah_read_le32(buf + 4);
  out->p_vaddr = aiah_read_le32(buf + 8);
  out->p_paddr = aiah_read_le32(buf + 12);
  out->p_filesz = aiah_read_le32(buf + 16);
  out->p_memsz = aiah_read_le32(buf + 20);
  out->p_flags = aiah_read_le32(buf + 24);
  out->p_align = aiah_read_le32(buf + 28);
}

/*
 * Parse and load a little-endian ELF32 i386 executable from elf_buf into
 * low_ram[0..model_base). Validates all program headers before writing to
 * low_ram and returns 0 on success or -1 on malformed/out-of-bounds input.
 */
static int aiah_load_elf32_buffer(const uint8_t *elf_buf, size_t elf_size,
                                  uint8_t *low_ram, uint64_t model_base,
                                  uint64_t *entry_out) {
  if (elf_buf == NULL || low_ram == NULL || entry_out == NULL) {
    return -1;
  }
  if (elf_size < AIAH_ELF32_EHDR_SIZE) {
    return -1;
  }

  AiahElf32Ehdr ehdr;
  aiah_decode_elf32_ehdr(elf_buf, &ehdr);
  if (ehdr.e_ident[0] != AIAH_ELFMAG0 || ehdr.e_ident[1] != AIAH_ELFMAG1 ||
      ehdr.e_ident[2] != AIAH_ELFMAG2 || ehdr.e_ident[3] != AIAH_ELFMAG3 ||
      ehdr.e_ident[AIAH_EI_CLASS] != AIAH_ELFCLASS32 ||
      ehdr.e_ident[AIAH_EI_DATA] != AIAH_ELFDATA2LSB ||
      ehdr.e_type != AIAH_ET_EXEC ||
      ehdr.e_machine != AIAH_EM_386 ||
      ehdr.e_phentsize != AIAH_ELF32_PHDR_SIZE ||
      ehdr.e_phnum == 0) {
    return -1;
  }

  if ((uint64_t)ehdr.e_entry >= model_base) {
    return -1;
  }

  uint64_t ph_off = (uint64_t)ehdr.e_phoff;
  uint64_t ph_bytes = (uint64_t)ehdr.e_phnum * (uint64_t)AIAH_ELF32_PHDR_SIZE;
  if (ph_off > (uint64_t)elf_size || ph_bytes > (uint64_t)elf_size - ph_off) {
    return -1;
  }

  for (uint16_t i = 0; i < ehdr.e_phnum; i++) {
    AiahElf32Phdr ph;
    size_t off = (size_t)ph_off + (size_t)i * AIAH_ELF32_PHDR_SIZE;
    aiah_decode_elf32_phdr(elf_buf + off, &ph);
    if (ph.p_type != AIAH_PT_LOAD) {
      continue;
    }
    if (ph.p_memsz < ph.p_filesz) {
      return -1;
    }
    if ((uint64_t)ph.p_offset > (uint64_t)elf_size ||
        (uint64_t)ph.p_filesz > (uint64_t)elf_size - (uint64_t)ph.p_offset) {
      return -1;
    }
    uint64_t mem_end = (uint64_t)ph.p_paddr + (uint64_t)ph.p_memsz;
    if (mem_end > model_base) {
      return -1;
    }
  }

  for (uint16_t i = 0; i < ehdr.e_phnum; i++) {
    AiahElf32Phdr ph;
    size_t off = (size_t)ph_off + (size_t)i * AIAH_ELF32_PHDR_SIZE;
    aiah_decode_elf32_phdr(elf_buf + off, &ph);
    if (ph.p_type != AIAH_PT_LOAD) {
      continue;
    }
    if (ph.p_filesz > 0) {
      memcpy(low_ram + (size_t)ph.p_paddr, elf_buf + (size_t)ph.p_offset,
             (size_t)ph.p_filesz);
    }
    if (ph.p_memsz > ph.p_filesz) {
      memset(low_ram + (size_t)ph.p_paddr + (size_t)ph.p_filesz, 0,
             (size_t)(ph.p_memsz - ph.p_filesz));
    }
  }

  *entry_out = (uint64_t)ehdr.e_entry;
  return 0;
}

#endif
