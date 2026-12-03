/**
 * Admin page for operators: manage agent identities, read the mint audit and run the health
 * check. It calls the app's existing tools only, so it adds no operation an agent could not
 * already see, and it never shows a token (the tools it uses return none).
 */

import { StrictMode, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Infer } from "apps";
import { createAppClient, mutationReference, queryReference } from "apps/client";
import { useAppQuery } from "apps/react";
import type {
  delete_agent_identity,
  health_check,
  list_agent_identities,
  list_mint_audit,
  upsert_agent_identity,
} from "../tools.js";
import {
  auditListSchema,
  deleteOutputSchema,
  healthSchema,
  identityListSchema,
  upsertOutputSchema,
} from "../schemas.js";
import { ICON_DARK, ICON_LIGHT } from "../icons.js";
import "./style.css";

type Identity = Infer<typeof identityListSchema>["identities"][number];
type Health = Infer<typeof healthSchema>;

/** The audit tool returns rows as JSON; this is the shape services/audit.ts writes. */
interface AuditEntry {
  id: string;
  tool: string;
  agentName?: string;
  installationId?: number;
  requestedRepositories?: string[];
  grantedRepositories?: string[];
  grantedPermissions?: Record<string, string>;
  status: "pending" | "success" | "failure";
  errorCode?: string;
  errorMessage?: string;
  createdAt: number;
}

const client = createAppClient();
const identitiesRef = queryReference<typeof list_agent_identities>("list_agent_identities");
const identitiesAtom = client.queryAtom(identitiesRef, {}, identityListSchema);
const auditRef = queryReference<typeof list_mint_audit>("list_mint_audit");
const healthRef = queryReference<typeof health_check>("health_check");
const upsertRef = mutationReference<typeof upsert_agent_identity>("upsert_agent_identity");
const deleteRef = mutationReference<typeof delete_agent_identity>("delete_agent_identity");

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "Something went wrong.";
}

function lines(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** `contents: write` lines to a permission map. */
function parsePermissions(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of lines(text)) {
    const [name, level] = line.split(":").map((part) => part.trim());
    if (name && level) out[name] = level;
  }
  return out;
}

function formatPermissions(permissions: Record<string, string> | undefined): string {
  return Object.entries(permissions ?? {})
    .map(([name, level]) => `${name}: ${level}`)
    .join("\n");
}

// Layout pieces -------------------------------------------------------------------------------

const card = "rounded-xl border border-[#d0d7de] bg-white dark:border-[#30363d] dark:bg-[#161b22]";
const button =
  "rounded-md border border-[#d0d7de] px-3 py-1.5 text-[13px] font-medium hover:bg-[#f3f4f6] disabled:opacity-50 dark:border-[#30363d] dark:hover:bg-[#21262d]";
const primaryButton =
  "rounded-md bg-[#1f883d] px-3 py-1.5 text-[13px] font-medium text-white hover:bg-[#1a7f37] disabled:opacity-50";
const input =
  "w-full rounded-md border border-[#d0d7de] bg-[#f6f8fa] px-2.5 py-1.5 text-[13px] dark:border-[#30363d] dark:bg-[#0d1117]";
const muted = "text-[#59636e] dark:text-[#9198a1]";

function Section(props: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className={`${card} overflow-hidden`}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#d0d7de] px-4 py-3 dark:border-[#30363d]">
        <h2 className="m-0 text-[15px] font-semibold">{props.title}</h2>
        <div className="flex flex-wrap items-center gap-2">{props.actions}</div>
      </div>
      {props.children}
    </section>
  );
}

function Alert(props: { children: ReactNode }) {
  return (
    <p
      role="alert"
      className="m-0 border-b border-[#ffcecb] bg-[#ffebe9] px-4 py-2 text-[13px] text-[#82071e] dark:border-[#8e1519] dark:bg-[#3c1618] dark:text-[#ffa198]"
    >
      {props.children}
    </p>
  );
}

function Pill(props: { tone: "good" | "bad" | "neutral"; children: ReactNode }) {
  const tones = {
    good: "bg-[#dafbe1] text-[#116329] dark:bg-[#12261e] dark:text-[#3fb950]",
    bad: "bg-[#ffebe9] text-[#82071e] dark:bg-[#3c1618] dark:text-[#ff7b72]",
    neutral: "bg-[#eff2f5] text-[#59636e] dark:bg-[#21262d] dark:text-[#9198a1]",
  };
  return (
    <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${tones[props.tone]}`}>
      {props.children}
    </span>
  );
}

// Health ----------------------------------------------------------------------------------------

function HealthPanel() {
  const [health, setHealth] = useState<Health>();
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState<string>();

  async function run() {
    setRunning(true);
    setFailure(undefined);
    try {
      setHealth(await client.query(healthRef, {}, healthSchema));
    } catch (error) {
      setFailure(messageOf(error));
    } finally {
      setRunning(false);
    }
  }

  return (
    <Section
      title="Health"
      actions={
        <button className={button} disabled={running} onClick={() => void run()}>
          {running ? "Checking…" : "Run health check"}
        </button>
      }
    >
      {failure && <Alert>{failure}</Alert>}
      <div className="px-4 py-3 text-[13px]">
        {!health ? (
          <p className={`m-0 ${muted}`}>
            Proves the linked GitHub App can sign in and mint for each installation in use. Each
            check mints a read-only token and revokes it at once.
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Pill tone={health.ok ? "good" : "bad"}>{health.ok ? "Healthy" : "Problems"}</Pill>
              {health.app && (
                <span>
                  App <strong>{health.app.slug}</strong> ({health.app.bot_login})
                </span>
              )}
            </div>
            {health.installations.map((installation) => {
              const check = health.mint_checks.find((c) => c.installation_id === installation.id);
              return (
                <div key={installation.id} className="flex flex-wrap items-center gap-2">
                  <span className={muted}>Installation {installation.id}</span>
                  <span>
                    {installation.account} · {installation.repository_selection} repositories
                  </span>
                  {check && (
                    <Pill tone={check.can_mint ? "good" : "bad"}>
                      {check.can_mint ? "can mint" : (check.problem ?? "cannot mint")}
                    </Pill>
                  )}
                  {installation.suspended && <Pill tone="bad">suspended</Pill>}
                </div>
              );
            })}
            {health.problems.map((problem) => (
              <p key={problem} className="m-0 text-[#cf222e] dark:text-[#ff7b72]">
                {problem}
              </p>
            ))}
            {health.identities
              .filter((identity) => identity.issues.length > 0)
              .map((identity) => (
                <p key={identity.name} className="m-0">
                  <strong>{identity.name}</strong>: {identity.issues.join(" ")}
                </p>
              ))}
          </div>
        )}
      </div>
    </Section>
  );
}

// Agents ----------------------------------------------------------------------------------------

interface Draft {
  name: string;
  displayName: string;
  allowed: string;
  permissions: string;
  active: boolean;
}

function draftOf(identity: Identity | undefined): Draft {
  return {
    name: identity?.name ?? "",
    displayName: identity?.display_name ?? "",
    allowed: (identity?.allowed_repositories ?? []).join("\n"),
    permissions: formatPermissions(identity?.default_permissions),
    active: identity?.active ?? true,
  };
}

function AgentForm(props: {
  identity: Identity | undefined;
  onDone: (message: string | undefined) => void;
}) {
  const [draft, setDraft] = useState(() => draftOf(props.identity));
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string>();
  const editing = props.identity !== undefined;
  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setFailure(undefined);
    try {
      // Every field is sent, so an emptied box clears the stored value (the tool's rule).
      const result = await client.mutate(
        upsertRef,
        {
          name: draft.name.trim(),
          display_name: draft.displayName.trim(),
          allowed_repositories: lines(draft.allowed),
          default_permissions: parsePermissions(draft.permissions),
          active: draft.active,
        },
        upsertOutputSchema,
      );
      props.onDone(result.warnings.length > 0 ? result.warnings.join(" ") : undefined);
    } catch (error) {
      setFailure(messageOf(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      onSubmit={(event) => void save(event)}
      className="border-b border-[#d0d7de] bg-[#f6f8fa] dark:border-[#30363d] dark:bg-[#0d1117]"
    >
      {failure && <Alert>{failure}</Alert>}
      <div className="grid gap-3 px-4 py-3 text-[13px] sm:grid-cols-2">
        <label className="flex flex-col gap-1">
          <span className="font-medium">Agent name</span>
          <input
            className={input}
            value={draft.name}
            onChange={(e) => set({ name: e.target.value })}
            disabled={editing}
            placeholder="frontend-agent"
            pattern="[a-z0-9][a-z0-9-]{0,62}"
            required
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Display name</span>
          <input
            className={input}
            value={draft.displayName}
            onChange={(e) => set({ displayName: e.target.value })}
            placeholder="Defaults to the agent name"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Allowed repositories</span>
          <textarea
            className={`${input} min-h-20 font-mono`}
            value={draft.allowed}
            onChange={(e) => set({ allowed: e.target.value })}
            placeholder={"org/repo\norg/*"}
          />
          <span className={muted}>
            One per line. <code>org/*</code> allows every repository of that owner, including new
            forks. Empty means every repository the installation can see.
          </span>
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Default permissions</span>
          <textarea
            className={`${input} min-h-20 font-mono`}
            value={draft.permissions}
            onChange={(e) => set({ permissions: e.target.value })}
            placeholder={"contents: write\npull_requests: write"}
          />
          <span className={muted}>
            One <code>name: level</code> per line. Empty uses contents and pull requests write.
          </span>
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={draft.active}
            onChange={(e) => set({ active: e.target.checked })}
          />
          <span>Active (may mint tokens)</span>
        </label>
        <div className="flex items-center justify-end gap-2">
          <button type="button" className={button} onClick={() => props.onDone(undefined)}>
            Cancel
          </button>
          <button type="submit" className={primaryButton} disabled={saving}>
            {saving ? "Saving…" : editing ? "Save changes" : "Create agent"}
          </button>
        </div>
      </div>
    </form>
  );
}

function AgentsPanel() {
  const { data, pending, error } = useAppQuery(identitiesAtom);
  const [editing, setEditing] = useState<Identity | "new">();
  const [notice, setNotice] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const identities = data?.identities ?? [];

  async function setActive(identity: Identity, active: boolean) {
    setBusy(identity.name);
    setFailure(undefined);
    try {
      await client.mutate(upsertRef, { name: identity.name, active }, upsertOutputSchema);
    } catch (err) {
      setFailure(messageOf(err));
    } finally {
      setBusy(undefined);
    }
  }

  async function remove(identity: Identity) {
    const sure = window.confirm(
      `Delete ${identity.name}? Its sessions stop refreshing. Tokens already issued keep working until they expire (at most one hour). The audit log is kept.`,
    );
    if (!sure) return;
    setBusy(identity.name);
    setFailure(undefined);
    try {
      await client.mutate(deleteRef, { agent: identity.name }, deleteOutputSchema);
      setNotice(`Deleted ${identity.name}.`);
    } catch (err) {
      setFailure(messageOf(err));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <Section
      title={`Agents${data ? ` (${identities.length})` : ""}`}
      actions={
        <button
          className={primaryButton}
          onClick={() => {
            setNotice(undefined);
            setEditing("new");
          }}
        >
          New agent
        </button>
      }
    >
      {(error || failure) && <Alert>{failure ?? error}</Alert>}
      {notice && (
        <p className="m-0 border-b border-[#d0d7de] px-4 py-2 text-[13px] dark:border-[#30363d]">
          {notice}
        </p>
      )}
      {editing !== undefined && (
        <AgentForm
          key={editing === "new" ? "new" : editing.name}
          identity={editing === "new" ? undefined : editing}
          onDone={(message) => {
            setEditing(undefined);
            setNotice(message);
          }}
        />
      )}
      {pending ? (
        <p className={`m-0 px-4 py-6 text-center text-[13px] ${muted}`}>Loading agents…</p>
      ) : identities.length === 0 ? (
        <p className={`m-0 px-4 py-6 text-center text-[13px] ${muted}`}>
          No agents yet. Create one so agents can call prepare_git_session.
        </p>
      ) : (
        <ul className="m-0 list-none p-0">
          {identities.map((identity) => (
            <li
              key={identity.name}
              className="flex flex-wrap items-start justify-between gap-3 border-b border-[#d0d7de] px-4 py-3 text-[13px] last:border-b-0 dark:border-[#30363d]"
            >
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <strong>{identity.name}</strong>
                  {identity.display_name !== identity.name && (
                    <span className={muted}>{identity.display_name}</span>
                  )}
                  <Pill tone={identity.active ? "good" : "neutral"}>
                    {identity.active ? "active" : "paused"}
                  </Pill>
                </div>
                <span className={`font-mono text-[12px] ${muted}`}>
                  {(identity.allowed_repositories ?? []).join(", ") || "every installed repository"}
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  className={button}
                  disabled={busy === identity.name}
                  onClick={() => {
                    setNotice(undefined);
                    setEditing(identity);
                  }}
                >
                  Edit
                </button>
                <button
                  className={button}
                  disabled={busy === identity.name}
                  onClick={() => void setActive(identity, !identity.active)}
                >
                  {identity.active ? "Pause" : "Resume"}
                </button>
                <button
                  className={`${button} text-[#cf222e] dark:text-[#ff7b72]`}
                  disabled={busy === identity.name}
                  onClick={() => void remove(identity)}
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

// Audit -----------------------------------------------------------------------------------------

function AuditPanel() {
  const [agent, setAgent] = useState("");
  const [status, setStatus] = useState("");
  const filter = useMemo(
    () => ({ agent: agent || undefined, status: status || undefined, limit: 50 }),
    [agent, status],
  );
  const atom = useMemo(() => client.queryAtom(auditRef, filter, auditListSchema), [filter]);
  const { data, pending, error } = useAppQuery(atom);
  const { data: identityData } = useAppQuery(identitiesAtom);
  const entries = (data?.entries ?? []) as unknown as AuditEntry[];

  return (
    <Section
      title="Mint audit"
      actions={
        <>
          <select className={input} value={agent} onChange={(e) => setAgent(e.target.value)}>
            <option value="">All agents</option>
            {(identityData?.identities ?? []).map((identity) => (
              <option key={identity.name} value={identity.name}>
                {identity.name}
              </option>
            ))}
          </select>
          <select className={input} value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">Any outcome</option>
            <option value="success">Success</option>
            <option value="failure">Failure</option>
            <option value="pending">Pending</option>
          </select>
        </>
      }
    >
      {error && <Alert>{error}</Alert>}
      {pending ? (
        <p className={`m-0 px-4 py-6 text-center text-[13px] ${muted}`}>Loading audit…</p>
      ) : entries.length === 0 ? (
        <p className={`m-0 px-4 py-6 text-center text-[13px] ${muted}`}>No mint attempts.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[12px]">
            <thead className={muted}>
              <tr>
                <th className="px-4 py-2 font-medium">When</th>
                <th className="px-2 py-2 font-medium">Tool</th>
                <th className="px-2 py-2 font-medium">Agent</th>
                <th className="px-2 py-2 font-medium">Repositories</th>
                <th className="px-4 py-2 font-medium">Outcome</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr
                  key={entry.id}
                  className="border-t border-[#d0d7de] align-top dark:border-[#30363d]"
                >
                  <td className="whitespace-nowrap px-4 py-2">
                    {new Date(entry.createdAt).toLocaleString()}
                  </td>
                  <td className="px-2 py-2 font-mono">{entry.tool}</td>
                  <td className="px-2 py-2">{entry.agentName ?? "—"}</td>
                  <td className="px-2 py-2 font-mono">
                    {(entry.grantedRepositories ?? entry.requestedRepositories ?? []).join(", ") ||
                      "all"}
                  </td>
                  <td className="px-4 py-2">
                    <Pill
                      tone={
                        entry.status === "success"
                          ? "good"
                          : entry.status === "failure"
                            ? "bad"
                            : "neutral"
                      }
                    >
                      {entry.status === "failure" ? (entry.errorCode ?? "failure") : entry.status}
                    </Pill>
                    {entry.errorMessage && (
                      <div className={`mt-1 max-w-md ${muted}`}>{entry.errorMessage}</div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

// Page ------------------------------------------------------------------------------------------

function iconUrl(svg: string): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function App() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-5xl flex-col gap-4 px-4 py-6">
      <header className="flex items-center gap-3">
        <picture>
          <source srcSet={iconUrl(ICON_DARK)} media="(prefers-color-scheme: dark)" />
          <img src={iconUrl(ICON_LIGHT)} alt="" className="h-9 w-9" />
        </picture>
        <div>
          <h1 className="m-0 text-[20px] font-semibold">GitHub Access Broker</h1>
          <p className={`m-0 text-[13px] ${muted}`}>
            Short-lived GitHub App tokens for agents. Commits are attributed to the App&apos;s bot.
          </p>
        </div>
      </header>
      <HealthPanel />
      <AgentsPanel />
      <AuditPanel />
    </main>
  );
}

const root = document.getElementById("root");
if (root === null) throw new Error("Missing app root");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
