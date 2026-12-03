/**
 * The checks every kernel process makes before it opens a connection
 * (`WF-21a`): the environment manifest it runs under is its own, so a process
 * configured as one environment cannot mint, register or reconcile under
 * another's lists. The manifest and issuer are `configureKernelIdentity`'s;
 * the listener is `configureKernelComposition`'s. A composition whose own
 * checks name its own settings passes them (`environmentChecks`).
 */

import type { EnvironmentManifest } from "@yourfriendaaron/capability";
import { kernelComposition } from "./composition.js";
import type { KernelListener } from "./composition.js";
import { KERNEL_CONFIG_ERROR, KernelConfigError, kernelIdentity } from "./identity/policy.js";

/**
 * The manifest's issuer is the kernel's issuer, byte for byte. The migration
 * command makes no such check: its files carry no issuer, audience or
 * redirect URI. Every operator command and the reconcile make it, since they
 * write what the manifest lists.
 */
export function assertManifestIssuer(): Readonly<EnvironmentManifest> {
  const identity = kernelIdentity();
  const checks = kernelComposition().environmentChecks;
  if (checks !== undefined) {
    checks.manifestIssuer();
    return identity.manifest();
  }
  const manifest = identity.manifest();
  if (manifest.issuer !== identity.issuer()) {
    throw new KernelConfigError(
      `${KERNEL_CONFIG_ERROR}: the environment manifest's issuer is not the kernel's issuer; a process serves the one environment its manifest declares`,
    );
  }
  return manifest;
}

/**
 * The check of a process that listens or runs a scheduled mode, made before
 * a connection opens or a port binds, answering the listener it binds: the
 * manifest's issuer is the kernel's, and a `local` manifest is served only by
 * a listener pinned to an interface that ends TLS itself. A deployment sets
 * neither, so its boot refuses the local manifest.
 */
export function assertEnvironmentIsThisProcess(): KernelListener {
  const composition = kernelComposition();
  if (composition.environmentChecks !== undefined) {
    composition.environmentChecks.thisProcess();
    return composition.listener?.() ?? {};
  }
  const manifest = assertManifestIssuer();
  const listener = composition.listener?.() ?? {};
  if (manifest.environment === "local" && (listener.host === undefined || listener.tls === undefined)) {
    throw new KernelConfigError(
      `${KERNEL_CONFIG_ERROR}: a local environment manifest is served only on a pinned interface over in-process TLS (the listener's host and tls); this process is configured as a deployment`,
    );
  }
  return listener;
}
