import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { KeyRound, Plus, Server, Trash } from 'lucide-react';
import { del, get, post, errorText } from '../../lib/api';
import { timeAgo } from '../../lib/format';
import { useAction, useInvalidate } from '../../lib/hooks';
import { Button } from '../../components/ui/button';
import { Field, Input } from '../../components/ui/form';
import { Alert, Card, CardHeader, CopyButton, EmptyState, PageHeader, Skeleton } from '../../components/ui/misc';
import { ConfirmDialog, Dialog } from '../../components/ui/overlay';

interface AppPassword {
  id: number;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

interface MailApps {
  imap: { host: string; port: number; security: string };
  smtp: { host: string; port: number; security: string; altPort: number; altSecurity: string };
  addresses: string[];
  totpEnabled: boolean;
  passwords: AppPassword[];
}

const KEY = ['mail-apps'];

export function MailAppsSettings() {
  const q = useQuery({ queryKey: KEY, queryFn: () => get<MailApps>('/account/mail-apps') });
  return (
    <div className="space-y-6">
      <PageHeader title="Mail apps" description="Add your MurphyInbox address to the Gmail app, Outlook, Apple Mail or Thunderbird." />
      {q.error ? (
        <Alert tone="danger">{errorText(q.error)}</Alert>
      ) : (
        <>
          <ServerSettings data={q.data} />
          <Alert title="What stays in sync">
            Read and unread, stars, moving between folders, deleting and sending all match the web app. Moving a message moves its whole conversation.
          </Alert>
          <AppPasswords passwords={q.data?.passwords} />
        </>
      )}
    </div>
  );
}

function ServerSettings({ data }: { data: MailApps | undefined }) {
  return (
    <Card>
      <CardHeader icon={<Server className="h-5 w-5" />} title="Server settings" description="Choose IMAP when the app asks for the account type." />
      {data ? (
        <dl className="divide-y divide-border">
          <Row label="Incoming (IMAP)" hint={`Port ${data.imap.port} · ${data.imap.security}`}>
            <Copyable text={data.imap.host} />
          </Row>
          <Row label="Outgoing (SMTP)" hint={`Port ${data.smtp.port} · ${data.smtp.security}, or ${data.smtp.altPort} · ${data.smtp.altSecurity}`}>
            <Copyable text={data.smtp.host} />
          </Row>
          <Row
            label="Username"
            hint={data.addresses.length > 1 ? 'Your full address. Add each one as its own account; they all use the same password.' : 'Your full address.'}
          >
            {data.addresses.map((a) => (
              <Copyable key={a} text={a} />
            ))}
            {data.addresses.length === 0 && <span className="text-sm text-muted">You don't have a mailbox yet.</span>}
          </Row>
          <Row label="Password">
            <span className="text-sm text-fg text-pretty">
              {data.totpEnabled
                ? 'An app password. Two-factor is on, so your account password won’t work here.'
                : 'An app password, or your account password.'}
            </span>
          </Row>
        </dl>
      ) : (
        <div className="space-y-3 p-5">
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-4 w-3/5" />
        </div>
      )}
    </Card>
  );
}

// Label on the left on wider screens, stacked above the value on phones.
function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 px-5 py-3 sm:flex-row sm:gap-4">
      <dt className="shrink-0 pt-1 text-[13px] text-muted sm:w-36">{label}</dt>
      <dd className="min-w-0 flex-1">
        {children}
        {hint && <p className="mt-0.5 text-xs text-muted text-pretty">{hint}</p>}
      </dd>
    </div>
  );
}

// Hostnames and addresses can be long; break anywhere rather than overflow on phones.
function Copyable({ text }: { text: string }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="min-w-0 text-sm font-medium break-all text-fg">{text}</span>
      <CopyButton text={text} className="shrink-0" />
    </div>
  );
}

function AppPasswords({ passwords }: { passwords: AppPassword[] | undefined }) {
  const invalidate = useInvalidate();
  const { run, busy } = useAction();
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<AppPassword | null>(null);
  return (
    <Card>
      <CardHeader
        icon={<KeyRound className="h-5 w-5" />}
        title="App passwords"
        description="Give each app its own password, so you can sign one out without touching the others."
        action={
          <Button size="sm" variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setCreating(true)}>
            <span className="hidden sm:inline">Create app password</span>
            <span className="sm:hidden">Create</span>
          </Button>
        }
      />
      {passwords === undefined ? null : passwords.length === 0 ? (
        <EmptyState icon={<KeyRound />} title="No app passwords">
          Create one for each mail app you use.
        </EmptyState>
      ) : (
        <div className="divide-y divide-border">
          {passwords.map((p) => (
            <div key={p.id} className="flex items-center gap-3 px-5 py-3">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium">{p.name}</div>
                <div className="text-xs text-muted">
                  created {timeAgo(p.createdAt)} · {p.lastUsedAt ? `last used ${timeAgo(p.lastUsedAt)}` : 'never used'}
                </div>
              </div>
              <Button size="xs" variant="ghost" icon={<Trash className="h-3.5 w-3.5" />} aria-label={`Revoke ${p.name}`} onClick={() => setRevoking(p)}>
                Revoke
              </Button>
            </div>
          ))}
        </div>
      )}
      <CreateAppPassword open={creating} onClose={() => setCreating(false)} onCreated={() => invalidate(KEY)} />
      <ConfirmDialog
        open={!!revoking}
        onClose={() => setRevoking(null)}
        icon={<Trash />}
        danger
        title={`Revoke “${revoking?.name}”?`}
        confirmLabel="Revoke"
        loading={busy === 'revoke'}
        onConfirm={() =>
          revoking &&
          run('revoke', () => del(`/account/app-passwords/${revoking.id}`).then(() => { setRevoking(null); return invalidate(KEY); }), 'App password revoked')
        }
      >
        Apps using it stop syncing and sending right away.
      </ConfirmDialog>
    </Card>
  );
}

function CreateAppPassword({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState('');
  const [created, setCreated] = useState<{ name: string; password: string } | null>(null);
  const [error, setError] = useState('');
  const { run, busy } = useAction();
  // Forget the password as soon as the dialog closes; it is only ever shown once.
  const close = () => {
    setName('');
    setCreated(null);
    setError('');
    onClose();
  };
  if (created)
    return (
      <Dialog
        open={open}
        onClose={close}
        icon={<KeyRound />}
        tone="primary"
        title={`App password for ${created.name}`}
        description="Enter it in the app's password field. You won't see it again."
        footer={
          <Button variant="primary" onClick={close} data-autofocus>
            Done
          </Button>
        }
      >
        <div className="rounded-lg border border-border bg-surface-2 px-4 py-3 text-center font-mono text-lg tracking-wider break-all text-fg select-all">{created.password}</div>
        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="text-xs text-muted">Spaces are optional.</span>
          <CopyButton text={created.password} />
        </div>
      </Dialog>
    );
  return (
    <Dialog
      open={open}
      onClose={close}
      title="Create app password"
      size="sm"
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" form="create-app-password" variant="primary" loading={busy === 'create'} disabled={!name.trim()}>
            Create
          </Button>
        </>
      }
    >
      <form
        id="create-app-password"
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          // Errors (like the 20-password limit) stay in the dialog instead of a toast behind it.
          run('create', async () => {
            setError('');
            try {
              const r = await post<{ id: number; name: string; password: string }>('/account/app-passwords', { name: name.trim() });
              setCreated(r);
              onCreated();
            } catch (err) {
              setError(errorText(err));
            }
          });
        }}
      >
        {error && <Alert tone="danger">{error}</Alert>}
        <Field label="Name" hint="The app or device it's for, so you can tell them apart later.">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="iPhone Mail" maxLength={60} required autoFocus />
        </Field>
      </form>
    </Dialog>
  );
}
