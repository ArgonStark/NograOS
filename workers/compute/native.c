/* Host for the fixed, device-free guest. Process exit releases all mappings and VM handles. */
#include <errno.h>
#include <inttypes.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <time.h>
#include <unistd.h>
#include "lease_limits.h"

extern const unsigned char guest_start[], guest_end[];

#if defined(__APPLE__) && defined(__aarch64__)
#include <Hypervisor/Hypervisor.h>

static int run_guest(void *ram, uint32_t seed, uint32_t *result) {
    hv_vcpu_t cpu;
    hv_vcpu_exit_t *stop;
    uint64_t value;
    if (hv_vm_create(NULL) != HV_SUCCESS ||
        hv_vm_map(ram, 0x10000, GUEST_BYTES, HV_MEMORY_READ | HV_MEMORY_EXEC) != HV_SUCCESS ||
        hv_vcpu_create(&cpu, &stop, NULL) != HV_SUCCESS) return 69;
    if (hv_vcpu_set_reg(cpu, HV_REG_CPSR, 0x3c5) != HV_SUCCESS ||
        hv_vcpu_set_reg(cpu, HV_REG_PC, 0x10000) != HV_SUCCESS ||
        hv_vcpu_set_reg(cpu, HV_REG_X0, seed) != HV_SUCCESS ||
        hv_vcpu_set_reg(cpu, HV_REG_X1, ITERATIONS) != HV_SUCCESS ||
        hv_vcpu_run(cpu) != HV_SUCCESS || stop->reason != HV_EXIT_REASON_EXCEPTION ||
        (stop->exception.syndrome >> 26) != 0x16 ||
        hv_vcpu_get_reg(cpu, HV_REG_X0, &value) != HV_SUCCESS) return 70;
    *result = (uint32_t)value;
    return 0;
}
#elif defined(__linux__) && defined(__x86_64__)
#include <fcntl.h>
#include <linux/kvm.h>
#include <sys/ioctl.h>

static int run_guest(void *ram, uint32_t seed, uint32_t *result) {
    int kvm = open("/dev/kvm", O_RDWR | O_CLOEXEC);
    if (kvm < 0 || ioctl(kvm, KVM_GET_API_VERSION, 0) != KVM_API_VERSION) return 69;
    int vm = ioctl(kvm, KVM_CREATE_VM, 0);
    if (vm < 0 || ioctl(vm, KVM_SET_TSS_ADDR, 0xfffbd000UL) < 0) return 69;
    struct kvm_userspace_memory_region slot = {
        .slot = 0, .guest_phys_addr = 0, .memory_size = GUEST_BYTES, .userspace_addr = (uintptr_t)ram
    };
    if (ioctl(vm, KVM_SET_USER_MEMORY_REGION, &slot) < 0) return 69;
    int cpu = ioctl(vm, KVM_CREATE_VCPU, 0);
    int size = ioctl(kvm, KVM_GET_VCPU_MMAP_SIZE, 0);
    if (cpu < 0 || size < (int)sizeof(struct kvm_run)) return 69;
    struct kvm_run *run = mmap(NULL, (size_t)size, PROT_READ | PROT_WRITE, MAP_SHARED, cpu, 0);
    struct kvm_sregs segments;
    if (run == MAP_FAILED || ioctl(cpu, KVM_GET_SREGS, &segments) < 0) return 69;
    segments.cs.base = 0;
    segments.cs.selector = 0;
    struct kvm_regs regs = {.rip = 0, .rflags = 2, .rax = seed, .rcx = ITERATIONS};
    if (ioctl(cpu, KVM_SET_SREGS, &segments) < 0 || ioctl(cpu, KVM_SET_REGS, &regs) < 0) return 69;
    if (ioctl(cpu, KVM_RUN, 0) < 0 || run->exit_reason != KVM_EXIT_HLT ||
        ioctl(cpu, KVM_GET_REGS, &regs) < 0) return 70;
    *result = (uint32_t)regs.rax;
    return 0;
}
#endif

static void *watch_owner(void *unused) {
    (void)unused;
    char byte;
    while (read(STDIN_FILENO, &byte, 1) < 0 && errno == EINTR) {}
    _exit(71); /* owner pipe closed or unexpected trailing input */
}

int main(void) {
    struct rlimit cpu = {CPU_SECONDS, CPU_SECONDS}, core = {0, 0};
    if (signal(SIGALRM, SIG_DFL) == SIG_ERR || setrlimit(RLIMIT_CPU, &cpu) || setrlimit(RLIMIT_CORE, &core)) return 69;
    sigset_t timers;
    sigemptyset(&timers);
    sigaddset(&timers, SIGALRM);
    if (pthread_sigmask(SIG_UNBLOCK, &timers, NULL)) return 69;
    alarm(WALL_SECONDS);
    unsigned char request[68];
    size_t read_bytes = 0;
    while (read_bytes < sizeof(request)) {
        ssize_t n = read(STDIN_FILENO, request + read_bytes, sizeof(request) - read_bytes);
        if (n <= 0) return 71;
        read_bytes += (size_t)n;
    }
    if (memcmp(request, MANIFEST_HASH, 64)) return 69;
    pthread_t owner;
    if (pthread_create(&owner, NULL, watch_owner, NULL)) return 69;
    size_t code_size = (uintptr_t)guest_end - (uintptr_t)guest_start;
    if (code_size == 0 || code_size > GUEST_BYTES) return 70;
    void *ram = mmap(NULL, GUEST_BYTES, PROT_READ | PROT_WRITE, MAP_ANONYMOUS | MAP_PRIVATE, -1, 0);
    if (ram == MAP_FAILED) return 69;
    memcpy(ram, guest_start, code_size);
#if defined(__APPLE__)
    __builtin___clear_cache(ram, (char *)ram + code_size);
#endif
    uint32_t seed, result;
    memcpy(&seed, request + 64, sizeof(seed)); /* Both supported architectures are little-endian. */
    int status = run_guest(ram, seed, &result);
    if (status) return status;
    struct timespec used;
    if (clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &used)) return 70;
    uint64_t cpu_ns = (uint64_t)used.tv_sec * 1000000000 + (uint64_t)used.tv_nsec;
    unsigned char wire[12];
    memcpy(wire, &result, 4);
    memcpy(wire + 4, &cpu_ns, 8);
    return write(STDOUT_FILENO, wire, sizeof(wire)) == sizeof(wire) ? 0 : 70;
}
