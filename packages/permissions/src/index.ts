import { ErrorCode, LocaleHubError, Role, ROLE_WEIGHT, roleMeets, type McpScope } from '@localehub/contracts';

/**
 * Authorization rules shared by the REST API, the Remote MCP and the Web UI.
 * Keeping them in one package is what makes spec §0.1.7 enforceable: there is exactly
 * one place that decides whether an actor may do something.
 */

export interface ActorContext {
  kind: 'user' | 'mcp' | 'system';
  userId: string;
  organizationId: string;
  /** organization level role (highest granted) */
  orgRole: Role | null;
  /** project id -> project role */
  projectRoles: Record<string, Role | null>;
  scopes: McpScope[];
  mcpClientId?: string;
  isPlatformAdmin?: boolean;
  /** for MCP tokens: the project allowlist the token is bound to */
  boundProjectIds?: string[];
  /** recorded on audit rows and translation versions */
  actorType?: 'user' | 'mcp' | 'system';
  /**
   * How the request authenticated. A `cookie` credential is attached ambiently by the browser,
   * so it additionally has to pass CSRF verification; a `bearer` credential is attached
   * deliberately by the caller and does not.
   */
  credentialSource?: 'bearer' | 'cookie';
}

/**
 * The ranking lives in `@localehub/contracts/roles` rather than here, because the web pages compare
 * roles too (to decide whether to offer a button) and this package is not importable from a browser
 * bundle — it reaches the `@localehub/contracts` root, and that reaches `node:crypto`.
 */
export function highestRole(roles: (Role | null | undefined)[]): Role | null {
  let best: Role | null = null;
  for (const role of roles) {
    if (!role) continue;
    if (!best || ROLE_WEIGHT[role] > ROLE_WEIGHT[best]) best = role;
  }
  return best;
}

export function roleAtLeast(actor: ActorContext, projectId: string, required: Role): boolean {
  if (actor.isPlatformAdmin) return true;
  return roleMeets(highestRole([actor.orgRole, actor.projectRoles[projectId]]), required);
}

export function assertRole(actor: ActorContext, projectId: string, required: Role): void {
  if (!roleAtLeast(actor, projectId, required)) {
    throw new LocaleHubError(ErrorCode.ROLE_INSUFFICIENT, `Role ${required} or higher is required for this project`, 403, {
      required,
      projectId,
    });
  }
}

/**
 * Project configuration is a human decision.
 *
 * An MCP token is minted by a person and carries that person's roles, but a role says what the
 * person may do — not what an agent may decide on their behalf. Renaming a project, changing its
 * source language, adding or removing locales/platforms, or deleting it is configuration: an agent
 * reads it and works within it. Refused as a policy violation rather than a role error, because
 * granting more roles would not change the answer.
 */
export function assertHumanConfiguration(actor: ActorContext, action: string): void {
  if (actor.kind === 'user') return;
  throw new LocaleHubError(
    ErrorCode.POLICY_VIOLATION,
    `${action}属于项目配置，只能由项目管理员在平台设置里完成；Agent / MCP Token 不能修改项目配置`,
    403,
  );
}

export function assertScope(actor: ActorContext, scope: McpScope): void {
  if (actor.isPlatformAdmin) return;
  if (actor.kind === 'user') return; // interactive sessions are governed by roles, not MCP scopes
  if (!actor.scopes.includes(scope)) {
    throw new LocaleHubError(ErrorCode.SCOPE_INSUFFICIENT, `Missing required scope: ${scope}`, 403, { required: scope });
  }
}

export function assertAnyScope(actor: ActorContext, scopes: McpScope[]): void {
  if (actor.isPlatformAdmin || actor.kind === 'user') return;
  if (!scopes.some((scope) => actor.scopes.includes(scope))) {
    throw new LocaleHubError(ErrorCode.SCOPE_INSUFFICIENT, `Missing required scope, one of: ${scopes.join(', ')}`, 403);
  }
}

/**
 * MCP tokens are bound to a project allowlist (spec §2.2). An empty allowlist means
 * "every project the user can already reach", never "every project in the database".
 */
export function assertProjectBound(actor: ActorContext, projectId: string): void {
  if (actor.isPlatformAdmin) return;
  if (actor.kind !== 'mcp') return;
  if (actor.boundProjectIds && actor.boundProjectIds.length > 0 && !actor.boundProjectIds.includes(projectId)) {
    throw new LocaleHubError(ErrorCode.PROJECT_ACCESS_DENIED, 'This token is not bound to the requested project', 403, {
      projectId,
    });
  }
}

/** Which locale a translator may edit (project member localeScope). */
export function assertLocaleAllowed(scope: string[] | undefined, locale: string): void {
  if (!scope || scope.length === 0) return;
  if (!scope.includes(locale)) {
    throw new LocaleHubError(ErrorCode.PROJECT_ACCESS_DENIED, `You are not assigned to locale ${locale}`, 403, { locale });
  }
}

/* ------------------------------------------------------------------ membership */

/**
 * Member management rules.
 *
 * Kept here with the rest of the authorization logic so there is still exactly one place that
 * decides who may do what. Three of these are privilege-escalation guards rather than
 * convenience checks, and each has a test:
 *
 *   1. you may never hand out a role above your own — otherwise an ORG_ADMIN mints an ORG_OWNER
 *      and the hierarchy is decorative;
 *   2. you may never modify a member whose role is above your own — otherwise an ORG_ADMIN
 *      demotes the owner who appointed them;
 *   3. an MCP token may never manage members — the same rule as minting tokens: this is an
 *      interactive act, and a leaked token must not be able to grow its own access.
 *
 * The remaining guard (at least one ORG_OWNER must survive) needs the database to evaluate and
 * lives in the service.
 */

function weight(role: Role | null | undefined): number {
  return role ? ROLE_WEIGHT[role] : 0;
}

export function canManageMembers(actor: ActorContext): boolean {
  if (actor.isPlatformAdmin) return true;
  if (actor.kind !== 'user') return false;
  return weight(actor.orgRole) >= ROLE_WEIGHT[Role.ORG_ADMIN];
}

export function assertCanManageMembers(actor: ActorContext): void {
  if (canManageMembers(actor)) return;
  throw new LocaleHubError(
    ErrorCode.ROLE_INSUFFICIENT,
    actor.kind === 'user'
      ? 'Organization admin or owner is required to manage members'
      : 'MCP tokens cannot manage organization members',
    403,
    { required: Role.ORG_ADMIN },
  );
}

/** May `actor` hand out `target` as an organization role? */
export function canGrantOrgRole(actor: ActorContext, target: Role): boolean {
  if (actor.isPlatformAdmin) return true;
  return weight(target) <= weight(actor.orgRole);
}

export function assertCanGrantOrgRole(actor: ActorContext, target: Role): void {
  if (canGrantOrgRole(actor, target)) return;
  throw new LocaleHubError(
    ErrorCode.ROLE_INSUFFICIENT,
    `You cannot grant ${target}: it outranks your own organization role`,
    403,
    { target, own: actor.orgRole },
  );
}

/** May `actor` change or remove a member who currently holds `current`? */
export function canManageMember(actor: ActorContext, current: Role): boolean {
  if (actor.isPlatformAdmin) return true;
  return weight(current) <= weight(actor.orgRole);
}

export function assertCanManageMember(actor: ActorContext, current: Role): void {
  if (canManageMember(actor, current)) return;
  throw new LocaleHubError(
    ErrorCode.ROLE_INSUFFICIENT,
    `You cannot modify a member whose role (${current}) outranks your own`,
    403,
    { target: current, own: actor.orgRole },
  );
}

export function isMemberManagerRole(role: Role | null | undefined): boolean {
  return weight(role) >= ROLE_WEIGHT[Role.ORG_ADMIN];
}

export const Permission = {
  PROJECT_READ: Role.READONLY,
  TRANSLATION_EDIT: Role.TRANSLATOR,
  TRANSLATION_SUBMIT: Role.TRANSLATOR,
  TRANSLATION_REVIEW: Role.REVIEWER,
  TRANSLATION_APPROVE: Role.REVIEWER,
  SYNC_PUSH: Role.DEVELOPER,
  SYNC_PULL: Role.DEVELOPER,
  SYNC_APPLY_REPORT: Role.DEVELOPER,
  PROJECT_MANAGE: Role.PROJECT_MANAGER,
  MEMBER_MANAGE: Role.PROJECT_MANAGER,
  TOKEN_MANAGE: Role.PROJECT_MANAGER,
  RELEASE_PUBLISH: Role.PROJECT_MANAGER,
  QA_RUN: Role.TRANSLATOR,
} as const satisfies Record<string, Role>;
