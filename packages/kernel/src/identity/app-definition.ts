/**
 * The apps a kernel serves besides itself, as its composition passes them
 * (`configureKernelIdentity`'s `apps`): each app's scope group, the scopes only
 * a person may hold, its first-party client's ceiling, its roles, the
 * capabilities the kill switch can name, and the words the admin pages use for
 * it. Its roles are managed on the kernel's one Authorization page. The kernel's own group is `identity/scopes.ts`; nothing here names an app.
 */

import type { ConfirmationDeclaration } from "@yourfriendaaron/capability";

/** `[done, to do]`: what was done (`opened the calendar`) and the bare verb phrase (`open the calendar`). */
export type ActionPhrase = readonly [string, string];

/**
 * A capability an app registers, as the kill switch lists it: its name, its
 * title and its audit action. An agent tool also names its required scope, so
 * the grant coverage report (`identity/coverage.ts`) can name each agent
 * client whose grant does not reach it (`IDN-11`).
 */
export interface KnownCapability {
  name: string;
  title: string;
  action: string;
  /** The capability's `required_scope`. */
  requiredScope?: string;
  /**
   * The capability's `side_effects`, as its descriptor declares them. A display
   * holds a scope only when every capability of the app requiring that scope
   * declares `read` alone (`identity/scopes.ts` `displayReadScopes`).
   */
  sideEffects?: readonly string[];
  /** True when the capability is on the agent surface (`mcp`), so it is an agent tool. */
  agentTool?: boolean;
  /**
   * The descriptor's `confirmation` (as-fsy.6): the confirmer role, four-eyes
   * and the `on_confirm` capability the kernel checks an inbox post against
   * and delivers the outcome to.
   */
  confirmation?: ConfirmationDeclaration;
  /** The descriptor's REST binding: where the kernel invokes an `on_confirm` capability. */
  rest?: { method: "POST"; path: string };
}

/**
 * One role an app's grants carry (`JWT-11`): `<app>.<tier>`. A tier is the set
 * of scopes its role carries, so one app can hold a member tier without the
 * outward scopes a lead tier holds (`JWT-15`). A person holding several of an
 * app's roles holds the union of their scopes.
 */
export interface AppRoleDefinition {
  name: string;
  /** The role as the admin pages name it (`DSN-07`), such as `notes access`. */
  label: string;
  /**
   * What the role lets a person do, in one sentence the Authorization page
   * shows beside it. Absent, the page names the role's scopes in words.
   */
  description?: string;
  /**
   * The scopes the role carries: one at least, each a scope of the app, none
   * repeated; refused at load otherwise. Absent, the role carries every scope
   * of the app, a scope added to the app included.
   */
  scopes?: readonly string[];
}

export interface KernelAppDefinition {
  /** The app's `kernel.app.name`, its scope prefix and its audit `app`. */
  name: string;
  /** The app as a title names it, such as `Notes`. */
  label: string;
  /** The app as a sentence names it (`uses notes`); `name` when absent. */
  noun?: string;
  /** Every scope of the app, in its declaration order; each is `<name>:<capability>`. */
  scopes: readonly string[];
  /** The scopes only a person may hold, never minted to a service (`JWT-17`). */
  humanOnlyScopes?: readonly string[];
  /**
   * The ceiling the app's first-party (non-agent) client is issued under,
   * keyed on its `kernel.app.name`. Absent, the app has no ordinary client and
   * one registered under its name is refused at issuance.
   *
   * SECURITY: a positive list the composition reviews, never derived from
   * `scopes`, so a scope added to the app's group reaches no ordinary client
   * until the list names it.
   */
  ordinaryCeiling?: readonly string[];
  /** The roles the bootstrap reconciler keeps defined for the app, one at least. */
  roles: readonly AppRoleDefinition[];
  /** The capabilities the app registers, for the kill switch's catalogue. */
  capabilities?: readonly KnownCapability[];
  /**
   * The admin pages' words for the audit actions this app records, by
   * action, named for the app's domains (`CAP-09`). They word only the rows
   * whose `app` is this one; a `kernel.*` entry is refused at declaration and
   * never read.
   */
  actionLabels?: Readonly<Record<string, ActionPhrase>>;
  /** Enrolled in the platform spend policy, so its people get limits. */
  spendPolicy?: boolean;
}

/** How a sentence names an app. */
export function appNoun(app: KernelAppDefinition): string {
  return app.noun ?? app.name;
}
