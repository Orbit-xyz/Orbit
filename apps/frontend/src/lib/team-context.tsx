"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import { useAuth } from "@/lib/auth-context";
import {
  ApiRequestError,
  addOrganizationMember,
  createOrganization,
  fetchOrganizationMembers,
  fetchOrganizations,
  removeOrganizationMember,
  updateOrganizationMemberRole,
} from "@/lib/api";
import {
  ROLE_PERMISSIONS,
  canManageRole,
  mapApiMember,
  organizationSlug,
  type Permission,
  type TeamMember,
  type TeamRole,
} from "@/lib/team-roles";

export {
  INVITABLE_ROLES,
  ROLE_PERMISSIONS,
  TEAM_ROLES,
  assignableRoles,
  canManageRole,
} from "@/lib/team-roles";
export type { Permission, TeamMember, TeamRole } from "@/lib/team-roles";

export type InviteError = "nameRequired" | "walletInvalid" | "walletDuplicate" | "server";

export type TeamActionResult = { ok: true } | { ok: false; message: string };

export type TeamStatus = "loading" | "ready" | "error";

interface TeamContextType {
  members: TeamMember[];
  /** The member record matching the connected wallet, if any. */
  currentMember: TeamMember | null;
  role: TeamRole;
  can: (permission: Permission) => boolean;
  /** True when the roster lives only in this browser (demo mode). */
  isDemo: boolean;
  status: TeamStatus;
  error: string | null;
  reload: () => void;
  inviteMember: (input: {
    name: string;
    walletAddress: string;
    role: TeamRole;
  }) => Promise<{ ok: true } | { ok: false; error: InviteError; message?: string }>;
  updateMemberRole: (id: string, role: TeamRole) => Promise<TeamActionResult>;
  removeMember: (id: string) => Promise<TeamActionResult>;
}

const TeamContext = createContext<TeamContextType | undefined>(undefined);

/** Demo-mode roster, kept only in this browser. */
const rosterKey = (merchantId: string) => `orbit_team_${merchantId}`;
/**
 * Display names for wallets. The backend stores only wallet addresses, so names
 * entered when inviting are kept locally as labels. They carry no permissions.
 */
const labelsKey = (merchantId: string) => `orbit_team_labels_${merchantId}`;

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch (err) {
    console.error(`Failed to read ${key}:`, err);
    return null;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage unavailable; state stays in memory
  }
}

function detectDemoMode(userId: string | undefined): boolean {
  if (typeof window !== "undefined") {
    const demo = new URLSearchParams(window.location.search).get("demo");
    if (demo === "true") return true;
    if (demo === "false") return false;
  }
  return process.env.NEXT_PUBLIC_DEMO_MODE === "true" || !userId;
}

const errorMessage = (err: unknown, fallback: string) => (err instanceof Error && err.message) || fallback;

export function TeamProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const merchantId = user?.id;
  const walletAddress = user?.walletAddress || user?.linkedVaults?.stellar || "";
  const isDemo = useMemo(() => detectDemoMode(merchantId), [merchantId]);

  const [members, setMembers] = useState<TeamMember[]>([]);
  const [organizationId, setOrganizationId] = useState<string | null>(null);
  const [status, setStatus] = useState<TeamStatus>("loading");
  const [error, setError] = useState<string | null>(null);
  /** The API refused to list members for this key's wallet (403). */
  const [forbidden, setForbidden] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const reload = useCallback(() => setReloadToken((n) => n + 1), []);

  const saveLabel = useCallback(
    (wallet: string, name: string) => {
      if (!merchantId || !name) return;
      const labels = readJson<Record<string, string>>(labelsKey(merchantId)) ?? {};
      writeJson(labelsKey(merchantId), { ...labels, [wallet]: name });
    },
    [merchantId]
  );

  // Load the roster: from the Organizations API, or from localStorage in demo mode.
  useEffect(() => {
    if (!user) {
      setMembers([]);
      setOrganizationId(null);
      setStatus("ready");
      return;
    }

    if (isDemo) {
      const stored = readJson<TeamMember[]>(rosterKey(user.id));
      setMembers(
        stored && stored.length > 0
          ? stored
          : [{ id: "tm_owner", name: user.businessName, walletAddress, role: "owner", joinedAt: user.createdAt }]
      );
      setOrganizationId(null);
      setForbidden(false);
      setError(null);
      setStatus("ready");
      return;
    }

    const controller = new AbortController();
    setStatus("loading");
    setError(null);
    setForbidden(false);

    (async () => {
      try {
        const organizations = await fetchOrganizations(controller.signal);
        // The merchant's first organization is its team. Create it on first visit;
        // the backend makes the API key's wallet its owner.
        const organization =
          organizations[0] ??
          (await createOrganization({
            name: user.businessName || "Team",
            slug: organizationSlug(user.businessName || "team", user.id),
          }));
        if (controller.signal.aborted) return;
        setOrganizationId(organization.id);

        const apiMembers = await fetchOrganizationMembers(organization.id, controller.signal);
        if (controller.signal.aborted) return;
        const labels = readJson<Record<string, string>>(labelsKey(user.id)) ?? {};
        setMembers(
          apiMembers.map((m) =>
            mapApiMember(m, labels[m.wallet_address] ?? (m.wallet_address === walletAddress ? user.businessName : undefined))
          )
        );
        setStatus("ready");
      } catch (err) {
        if (controller.signal.aborted) return;
        setMembers([]);
        if (err instanceof ApiRequestError && err.status === 403) setForbidden(true);
        setError(errorMessage(err, "Failed to load team members"));
        setStatus("error");
      }
    })();

    return () => controller.abort();
    // Reload when the session, mode or retry token changes; wallet changes are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [merchantId, isDemo, reloadToken]);

  // Demo mode: keep the owner row pointed at the merchant's wallet once one is linked.
  useEffect(() => {
    if (!isDemo || !walletAddress) return;
    setMembers((prev) => {
      const owner = prev.find((m) => m.role === "owner");
      if (!owner || owner.walletAddress) return prev;
      const next = prev.map((m) => (m.id === owner.id ? { ...m, walletAddress } : m));
      if (merchantId) writeJson(rosterKey(merchantId), next);
      return next;
    });
  }, [isDemo, walletAddress, merchantId]);

  const persistDemo = useCallback(
    (next: TeamMember[]) => {
      setMembers(next);
      if (merchantId) writeJson(rosterKey(merchantId), next);
    },
    [merchantId]
  );

  const currentMember = useMemo(
    () => (walletAddress ? members.find((m) => m.walletAddress === walletAddress) ?? null : null),
    [members, walletAddress]
  );

  // A wallet on the roster gets its backend role. If the API refused this key's
  // wallet access to the roster, it is treated as a viewer. Otherwise the signed-in
  // merchant is the account owner; the backend still enforces roles on its routes.
  const role: TeamRole = currentMember?.role ?? (forbidden ? "viewer" : "owner");

  const can = useCallback((permission: Permission) => ROLE_PERMISSIONS[role].includes(permission), [role]);

  const inviteMember: TeamContextType["inviteMember"] = useCallback(
    async ({ name, walletAddress: address, role: inviteRole }) => {
      const cleanName = name.trim();
      const cleanAddress = address.trim();
      if (!cleanName) return { ok: false, error: "nameRequired" };
      if (!StrKey.isValidEd25519PublicKey(cleanAddress)) return { ok: false, error: "walletInvalid" };
      if (members.some((m) => m.walletAddress === cleanAddress)) {
        return { ok: false, error: "walletDuplicate" };
      }
      const grantedRole: TeamRole = inviteRole === "owner" ? "viewer" : inviteRole;

      if (isDemo) {
        persistDemo([
          ...members,
          {
            id: "tm_" + Math.random().toString(36).substring(2, 9),
            name: cleanName,
            walletAddress: cleanAddress,
            role: grantedRole,
            joinedAt: new Date().toISOString(),
          },
        ]);
        return { ok: true };
      }

      if (!organizationId) return { ok: false, error: "server", message: error ?? "Team is not loaded yet" };
      try {
        const created = await addOrganizationMember(organizationId, { wallet_address: cleanAddress, role: grantedRole });
        saveLabel(cleanAddress, cleanName);
        setMembers((prev) => [...prev, mapApiMember(created, cleanName)]);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: "server", message: errorMessage(err, "Failed to invite member") };
      }
    },
    [members, isDemo, persistDemo, organizationId, error, saveLabel]
  );

  const updateMemberRole: TeamContextType["updateMemberRole"] = useCallback(
    async (id, nextRole) => {
      const target = members.find((m) => m.id === id);
      if (!target) return { ok: false, message: "Member not found" };
      if (!canManageRole(role, target.role) || !canManageRole(role, nextRole)) {
        return { ok: false, message: "Your role cannot make this change" };
      }
      if (isDemo) {
        persistDemo(members.map((m) => (m.id === id ? { ...m, role: nextRole } : m)));
        return { ok: true };
      }
      if (!organizationId) return { ok: false, message: "Team is not loaded yet" };
      try {
        const updated = await updateOrganizationMemberRole(organizationId, target.walletAddress, nextRole);
        setMembers((prev) => prev.map((m) => (m.id === id ? mapApiMember(updated, m.name) : m)));
        return { ok: true };
      } catch (err) {
        return { ok: false, message: errorMessage(err, "Failed to change role") };
      }
    },
    [members, role, isDemo, persistDemo, organizationId]
  );

  const removeMember: TeamContextType["removeMember"] = useCallback(
    async (id) => {
      const target = members.find((m) => m.id === id);
      if (!target) return { ok: false, message: "Member not found" };
      if (!canManageRole(role, target.role)) return { ok: false, message: "Your role cannot remove this member" };
      if (isDemo) {
        persistDemo(members.filter((m) => m.id !== id));
        return { ok: true };
      }
      if (!organizationId) return { ok: false, message: "Team is not loaded yet" };
      try {
        await removeOrganizationMember(organizationId, target.walletAddress);
        setMembers((prev) => prev.filter((m) => m.id !== id));
        return { ok: true };
      } catch (err) {
        return { ok: false, message: errorMessage(err, "Failed to remove member") };
      }
    },
    [members, role, isDemo, persistDemo, organizationId]
  );

  return (
    <TeamContext.Provider
      value={{
        members,
        currentMember,
        role,
        can,
        isDemo,
        status,
        error,
        reload,
        inviteMember,
        updateMemberRole,
        removeMember,
      }}
    >
      {children}
    </TeamContext.Provider>
  );
}

export function useTeam() {
  const context = useContext(TeamContext);
  if (!context) {
    throw new Error("useTeam must be used within a TeamProvider");
  }
  return context;
}
