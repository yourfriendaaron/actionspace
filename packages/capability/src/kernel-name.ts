/**
 * The kernel's identifier, the core's own word (`ARCH-26`): the kernel
 * package's `KERNEL_APP`, the one name the kernel's declaration takes and no
 * app's, and the only app under which the pipeline admits an operator context
 * (`AUD-06d`). It imports nothing, so `app-declarations.ts` stays free of the
 * runtime.
 */
export const KERNEL_NAME = "kernel";
