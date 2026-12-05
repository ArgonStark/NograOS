/* Only this fixed guest is linked. Its initial registers contain seed and iteration count. */
#if defined(__APPLE__) && defined(__aarch64__)
.section __TEXT,__const
.balign 4
.globl _guest_start, _guest_end
_guest_start:
1:  add  w0, w0, w1
    subs w1, w1, #1
    b.ne 1b
    hvc  #0
_guest_end:
#elif defined(__linux__) && defined(__x86_64__)
.section .rodata
.code16
.globl guest_start, guest_end
guest_start:
1:  addl %ecx, %eax
    decl %ecx
    jnz 1b
    hlt
guest_end:
.section .note.GNU-stack,"",@progbits
#else
#error "Unsupported native virtualization backend"
#endif
