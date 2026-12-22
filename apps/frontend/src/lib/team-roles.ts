/**
 * Team roles and permissions, shared by the dashboard and mirrored from the
 * backend (`apps/backend/organizations.js`). The role names are identical on
 * both sides, so no translation table is needed: a member's backend role is
 * used as-is for every `can(...)` check.
 */

export type TeamRole = "owner" | "admin" | "developer" | "viewer";

export type Permission = "view" | "manageKeys" | "runPayroll" | "manageTeam";

/** Ordered from most to least privileged, matching the backend ROLES rank. */
export const TEAM_ROLES: TeamRole[] = ["owner", "admin", "developer", "viewer"];

/** Roles that can be handed out; there is exactly one owner. */
export const INVITABLE_ROLES: TeamRole[] = ["admin", "developer", "viewer"];

export const ROLE_PERMISSIONS: Record<TeamRole, Permission[]> = {
  owner: ["view", "manageKeys", "runPayroll", "manageTeam"],
  admin: ["view", "manageKeys", "runPayroll", "manageTeam"],
  developer: ["view", "manageKeys"],
  viewer: ["view"],
};

export interface TeamMember {
  id: string;
  name: string;
  walletAddress: string;
  role: TeamRole;
  joinedAt: string;
}

/** Member row as returned by `GET /organizations/:id/members`. */
export interface ApiOrganizationMember {
  id: string;
  organization_id: string;
  wallet_address: string;
  role: string;
  created_at: string;
}

export function isTeamRole(value: unknown): value is TeamRole {
  return typeof value === "string" && (TEAM_ROLES as string[]).includes(value);
}

/**
 * Same rule as the backend `canManage`: an actor may invite, re-role or remove
 * only members strictly below its own role, and may only grant such roles.
 */
export function canManageRole(actor: TeamRole, target: TeamRole): boolean {
  return TEAM_ROLES.indexOf(actor) < TEAM_ROLES.indexOf(target);
}

/** Roles the actor may assign to a new or existing member. */
export function assignableRoles(actor: TeamRole): TeamRole[] {
  return INVITABLE_ROLES.filter((role) => canManageRole(actor, role));
}

export function shortWallet(address: string): string {
  return address.length > 14 ? `${address.slice(0, 6)}…${address.slice(-6)}` : address;
}

/**
 * Maps a backend member to the dashboard model. The backend stores only the
 * wallet, so the display name comes from a local label when one exists.
 * Unknown roles fall back to the least privileged one.
 */
export function mapApiMember(member: ApiOrganizationMember, label?: string): TeamMember {
  return {
    id: member.id,
    name: label?.trim() || shortWallet(member.wallet_address),
    walletAddress: member.wallet_address,
    role: isTeamRole(member.role) ? member.role : "viewer",
    joinedAt: member.created_at,
  };
}

/** A slug that satisfies the backend pattern `^[a-z0-9]+(?:-[a-z0-9]+)*$`. */
export function organizationSlug(name: string, merchantId: string): string {
  const base = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  const suffix = merchantId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8);
  return [base || "team", suffix].filter(Boolean).join("-");
}
