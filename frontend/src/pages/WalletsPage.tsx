import { Trash2, Wallet } from 'lucide-react';
import { KeyboardEvent, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { PasswordConfirmModal } from '../components/PasswordConfirmModal';
import { WalletIconRenderer } from '../components/WalletIconRenderer';
import { WalletForm, WalletPayload } from '../components/WalletForm';
import { WalletFieldRows } from '../components/WalletFieldRows';
import { warnIfServerDroppedFields } from '../components/WalletFieldsEditor';
import { Icon } from '../components/Icon';
import { TileAmount } from '../components/TileAmount';
import { Alert, Badge, Button, Card, EmptyState, RefreshButton } from '../components/ui';
import { ApiError } from '../api/client';
import { isOptimistic } from '../hooks/useExcelDB';
import { useWallets } from '../hooks/useWallets';
import { cx } from '../lib/format';
import { useMobileV2 } from '../lib/mobileLayout';
import { useMoneyFormatter } from '../state/SettingsContext';
import { WalletBalance, WalletMode } from '../types';
import { WalletsSkeleton } from '../components/skeleton/pageSkeletons';
import { WalletKindHeader } from '../components/WalletKindHeader';
import { groupWalletsByKind } from '../lib/walletKinds';

export function WalletsPage() {
  const { t } = useTranslation();
  const money = useMoneyFormatter();
  /* The new phone layout's bank cards; false on desktop and in Classic. */
  const mobileV2 = useMobileV2();
  const [showArchived, setShowArchived] = useState(false);

  /* With archived rows: "Show archived" needs them, and AppShell prefetches
     this same key for the page. */
  const wallets = useWallets({ includeArchived: true });
  const [editing, setEditing] = useState<WalletBalance | undefined>();
  const [formOpen, setFormOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const visible = wallets.items.filter((w) => showArchived || !w.archived);

  /** Closes immediately — the card is already in the list. See TransactionsPage. */
  function save(payload: WalletPayload) {
    const pending = editing ? wallets.update(editing.id, payload) : wallets.create(payload);
    setFormOpen(false);
    setEditing(undefined);
    pending.then((reply) => warnIfServerDroppedFields(payload.fields, reply, t)).catch(() => undefined);
    return Promise.resolve();
  }

  /* ---- Deleting, which is the one action that re-authenticates ----
     The native confirm() this replaced could be dismissed by muscle memory and
     proved nothing about who was at the keyboard. The password is checked by
     the server inside the same request that deletes, so this dialog is the
     prompt, not the protection. */
  const [deleting, setDeleting] = useState<WalletBalance | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  /** Ticked by the user, once the server has said what else would go. */
  const [cascade, setCascade] = useState(false);
  /** The server refused: this wallet still has records attached. */
  const [needsCascade, setNeedsCascade] = useState(false);

  function askToDelete(wallet: WalletBalance) {
    setDeleting(wallet);
    setPasswordError(null);
    setDeleteError(null);
    setCascade(false);
    setNeedsCascade(false);
    setNotice(null);
  }

  function closeDelete() {
    setDeleting(null);
    setPasswordError(null);
    setDeleteError(null);
    setCascade(false);
    setNeedsCascade(false);
  }

  async function confirmDelete(password: string) {
    const wallet = deleting;
    if (!wallet) return;

    setDeleteBusy(true);
    setPasswordError(null);
    setDeleteError(null);
    try {
      await wallets.deleteWallet(wallet.id, password, { cascade });
      setNotice(
        cascade
          ? t('wallets.deletedWithRecords', { name: wallet.name })
          : t('wallets.deleted', { name: wallet.name }),
      );
      closeDelete();
    } catch (err) {
      const code = err instanceof ApiError ? err.code : '';
      const message = err instanceof Error ? err.message : t('common.somethingWentWrong');

      if (code === 'WRONG_PASSWORD' || code === 'PASSWORD_REQUIRED') {
        /* Against the field, so the one thing to fix is the one thing marked.
           The typed value is left alone — this is usually a typo. */
        setPasswordError(t('confirm.wrongPassword'));
      } else if (code === 'WALLET_NOT_EMPTY') {
        /* The server counted what is attached and refused. Its message carries
           the numbers, so it is shown verbatim rather than paraphrased, and
           the cascade switch appears — unticked, because destroying history
           has to be chosen, never inherited from a previous attempt. */
        setDeleteError(message);
        setNeedsCascade(true);
        setCascade(false);
      } else {
        setDeleteError(message);
      }
    } finally {
      setDeleteBusy(false);
    }
  }


  // Presentational split only — one fetch, two groups.
  const spending = visible.filter((w) => w.mode === 'expense');
  const investing = visible.filter((w) => w.mode === 'investment');

  /* What each wallet adds to its mode's total; a kind's subtotal adds the
     same, so the kinds sum to the mode total (credit cards negative). */
  const totalOf = (items: WalletBalance[]) =>
    items.reduce((sum, w) => sum + w.balance + (w.mode === 'investment' ? w.investedCost : 0), 0);
  const spendingTotal = totalOf(spending);
  const investingTotal = totalOf(investing);

  function openNew() {
    setEditing(undefined);
    wallets.clearMutationError();
    setFormOpen(true);
  }

  /* Shared by both layouts. A card's balance is stored negative like every
     other debt, but "Balance -฿5,000" is not how anyone thinks about a card:
     it is flipped for reading only — nothing downstream sees the change. */
  const balanceLabel = (wallet: WalletBalance) =>
    wallet.type === 'CREDIT'
      ? t('wallets.owed')
      : wallet.mode === 'investment'
        ? t('wallets.cash')
        : t('common.balance');
  const balanceShown = (wallet: WalletBalance) =>
    wallet.type === 'CREDIT' ? Math.max(0, -wallet.balance) : wallet.balance;

  const walletActions = (wallet: WalletBalance) => (
    <>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          setEditing(wallet);
          wallets.clearMutationError();
          setFormOpen(true);
        }}
      >
        {t('common.edit')}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => void wallets.update(wallet.id, { archived: !wallet.archived })}
      >
        {wallet.archived ? t('common.restore') : t('common.archive')}
      </Button>
      <Button size="sm" variant="ghost" onClick={() => askToDelete(wallet)}>
        {t('common.delete')}
      </Button>
    </>
  );

  /**
   * The new phone layout: the wallet as a bank card — name, kind and the
   * headline balance on the theme's accent — then the rest as detail rows and
   * the same three actions as full-size buttons. Every figure and action the
   * classic card has, nothing behind a tap.
   */
  const walletCardV2 = (wallet: WalletBalance) => (
    <article
      key={wallet.id}
      className={cx(
        'wallet-card wallet-card--v2',
        wallet.archived && 'is-archived',
        isOptimistic(wallet) && 'is-pending',
      )}
    >
      <div className="wallet-bankcard">
        <header className="wallet-bankcard-top">
          <WalletIconRenderer icon={wallet.icon} color={wallet.color} className="avatar" />
          <div className="wallet-bankcard-id">
            <span className="wallet-card-name truncate">{wallet.name}</span>
            <span className="wallet-bankcard-sub truncate">
              {wallet.type === 'CREDIT' ? t('wallets.creditCard') : wallet.kind} · {wallet.currency}
            </span>
          </div>
          {wallet.archived && <Badge>{t('wallets.archived')}</Badge>}
        </header>
        <div className="wallet-bankcard-balance">
          <span className="wallet-bankcard-label">{balanceLabel(wallet)}</span>
          <span className={cx('wallet-bankcard-value', wallet.balance < 0 && 'is-negative')}>
            <TileAmount text={money(balanceShown(wallet))} code={money.display} />
          </span>
        </div>
      </div>

      <dl className="wallet-rows">
        {wallet.mode === 'investment' ? (
          <div className="wallet-row">
            <dt>{t('wallets.invested')}</dt>
            <dd>{money(wallet.investedCost)}</dd>
          </div>
        ) : (
          <div className="wallet-row">
            <dt>{t('wallets.activity')}</dt>
            <dd>{wallet.transactionCount}</dd>
          </div>
        )}
        {wallet.note && (
          <div className="wallet-row wallet-row--note">
            <dt>{t('common.note')}</dt>
            <dd>
              <WalletNote text={wallet.note} />
            </dd>
          </div>
        )}
        <div className="wallet-row wallet-row--muted">
          <dt>{t('wallets.openedWith', { amount: money(wallet.openingBalance, { compact: true }) })}</dt>
        </div>
      </dl>

      <WalletFieldRows fields={wallet.fields} className="wf-rows--v2" />

      {/* Edit and Archive side by side; Delete apart, as a quieter outlined
          icon, so it is not the button a thumb lands on by accident. Same
          handlers and the same confirmation as the classic card. */}
      <div className="wallet-actions">
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setEditing(wallet);
            wallets.clearMutationError();
            setFormOpen(true);
          }}
        >
          {t('common.edit')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void wallets.update(wallet.id, { archived: !wallet.archived })}
        >
          {wallet.archived ? t('common.restore') : t('common.archive')}
        </Button>
        <button
          type="button"
          className="wallet-delete"
          aria-label={t('common.delete')}
          title={t('common.delete')}
          onClick={() => askToDelete(wallet)}
        >
          <Icon icon={Trash2} size="sm" />
        </button>
      </div>
    </article>
  );

  /** One wallet, as a card in the mode's grid. */
  const walletCard = (wallet: WalletBalance) => (
    <article
      key={wallet.id}
      className={cx('wallet-card', wallet.archived && 'is-archived', isOptimistic(wallet) && 'is-pending')}
    >
      <header className="wallet-card-head">
        <WalletIconRenderer icon={wallet.icon} color={wallet.color} className="avatar" />
        <div className="stack stack--tight" style={{ gap: 2 }}>
          <span className="wallet-card-name truncate">{wallet.name}</span>
          <span className="list-item-sub">
            {wallet.type === 'CREDIT' ? t('wallets.creditCard') : wallet.kind} · {wallet.currency}
          </span>
        </div>
        {wallet.archived && <Badge>{t('wallets.archived')}</Badge>}
      </header>

      <div className="wallet-card-figures">
        <div className="metric">
          {/* A card's balance is stored negative like every other debt, but
              "Balance -฿5,000" is not how anyone thinks about a card. Flipped
              here for reading only — nothing downstream sees the change. */}
          <span className="section-label">{balanceLabel(wallet)}</span>
          <span className={cx('metric-value', wallet.balance < 0 && 'text-negative')}>
            {money(balanceShown(wallet))}
          </span>
        </div>
        {wallet.mode === 'investment' ? (
          <div className="metric metric--accent">
            <span className="section-label">{t('wallets.invested')}</span>
            <span className="metric-value">{money(wallet.investedCost)}</span>
          </div>
        ) : (
          <div className="metric">
            <span className="section-label">{t('wallets.activity')}</span>
            <span className="metric-value">{wallet.transactionCount}</span>
          </div>
        )}
      </div>

      {wallet.note && <p className="wallet-card-note truncate">{wallet.note}</p>}

      <WalletFieldRows fields={wallet.fields} />

      <footer className="wallet-card-foot">
        <span className="section-label">
          {t('wallets.openedWith', { amount: money(wallet.openingBalance, { compact: true }) })}
        </span>
        <div className="row-actions">
          {walletActions(wallet)}
        </div>
      </footer>
    </article>
  );

  const group = (
    key: WalletMode,
    label: string,
    caption: string,
    total: number,
    items: WalletBalance[],
    emptyText: string,
  ) => (
    <section key={key} className="wallet-group">
      <header className="wallet-group-head">
        <div className="stack" style={{ gap: 2 }}>
          <h2 className="wallet-group-title">{label}</h2>
          <span className="list-item-sub">{caption}</span>
        </div>
        <div className="wallet-group-total">
          <span className="section-label">{t('common.total')}</span>
          <span className="metric-value">{money(total, { compact: true })}</span>
        </div>
      </header>

      {items.length === 0 ? (
        <div className="wallet-group-empty">
          <p className="text-muted">{emptyText}</p>
          <Button size="sm" onClick={openNew}>
            {t('common.addOne')}
          </Button>
        </div>
      ) : (
        /* One small header per wallet kind, between the cards. */
        groupWalletsByKind(items, key).map((kindGroup) => (
          <section key={kindGroup.kind} className="wallet-kind">
            <WalletKindHeader
              kind={kindGroup.kind}
              count={kindGroup.items.length}
              total={money(totalOf(kindGroup.items), { compact: true })}
            />
            <div className="wallet-grid">{kindGroup.items.map(mobileV2 ? walletCardV2 : walletCard)}</div>
          </section>
        ))
      )}
    </section>
  );

  return (
    <>
      <div className="page-head">
        <div className="stack" style={{ gap: 4 }}>
          <span className="section-label">{t('wallets.accounts')}</span>
          <h1 className="page-title">{t('wallets.title')}</h1>
          <p className="page-lede">
            {t('wallets.lede')}
          </p>
        </div>
        <div className="cluster">
          <RefreshButton
            onRefresh={wallets.refresh}
            busy={wallets.isValidating}
            label={t('wallets.refresh')}
          />
          <Button size="sm" onClick={() => setShowArchived((v) => !v)}>
            {showArchived ? t('wallets.hideArchived') : t('wallets.showArchived')}
          </Button>
          <Button size="sm" variant="primary" onClick={openNew}>
            {t('wallets.newWallet')}
          </Button>
        </div>
      </div>

      {wallets.mutationError && (
        <Alert tone="error" onDismiss={wallets.clearMutationError}>
          {wallets.mutationError}
        </Alert>
      )}
      {notice && (
        <Alert tone="success" onDismiss={() => setNotice(null)}>
          {notice}
        </Alert>
      )}

      {wallets.initialLoading ? (
        <WalletsSkeleton />
      ) : wallets.error && !wallets.items.length ? (
        <Card>
          <Alert tone="error">{wallets.error}</Alert>
        </Card>
      ) : visible.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Icon icon={Wallet} size="xl" />}
            title={t('wallets.emptyTitle')}
            description={t('wallets.emptyBody')}
            action={
              <Button variant="primary" onClick={openNew}>
                {t('wallets.createWallet')}
              </Button>
            }
          />
        </Card>
      ) : (
        <>
          {group(
            'expense',
            t('wallets.spendingGroup'),
            t('wallets.spendingCaption'),
            spendingTotal,
            spending,
            t('wallets.spendingEmpty'),
          )}
          {group(
            'investment',
            t('wallets.investingGroup'),
            t('wallets.investingCaption'),
            investingTotal,
            investing,
            t('wallets.investingEmpty'),
          )}
        </>
      )}

      <WalletForm
        open={formOpen}
        wallet={editing}
        busy={wallets.mutating}
        error={wallets.mutationError}
        onClose={() => {
          setFormOpen(false);
          setEditing(undefined);
          wallets.clearMutationError();
        }}
        onSubmit={save}
      />

      <PasswordConfirmModal
        open={deleting !== null}
        title={t('wallets.deleteTitle', { name: deleting?.name ?? '' })}
        warning={
          <>
            <strong>{t('wallets.deleteWarning', { name: deleting?.name ?? '' })}</strong>
            <p>{t('wallets.deleteWarningBody')}</p>
          </>
        }
        confirmLabel={cascade ? t('wallets.deleteEverything') : t('wallets.deleteConfirm')}
        busy={deleteBusy}
        passwordError={passwordError}
        error={deleteError}
        extra={
          /* Only after the server has said what is attached. Offering it up
             front would invite someone to tick "and everything in it" before
             they knew what "everything" was. */
          needsCascade ? (
            <label className="pw-confirm-cascade">
              <input
                type="checkbox"
                checked={cascade}
                onChange={(event) => setCascade(event.target.checked)}
              />
              <span>{t('wallets.deleteCascadeOption')}</span>
            </label>
          ) : undefined
        }
        onConfirm={(password) => void confirmDelete(password)}
        onClose={closeDelete}
      />
    </>
  );
}

/**
 * A wallet's note in the new phone layout: two lines with "…", and — only when
 * it is actually longer than that — a tap (or Enter / Space) to show it all.
 * The same element throughout, so the measurement never loses its target.
 */
function WalletNote({ text }: { text: string }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [open, setOpen] = useState(false);
  const [clamped, setClamped] = useState(false);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || open) return;
    const check = () => setClamped(element.scrollHeight > element.clientHeight + 1);
    check();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(check) : null;
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [open, text]);

  const toggles = clamped || open;
  const toggle = () => setOpen((value) => !value);
  return (
    <span
      ref={ref}
      className={cx('wallet-note-text', open && 'is-open', toggles && 'is-toggle')}
      role={toggles ? 'button' : undefined}
      tabIndex={toggles ? 0 : undefined}
      aria-expanded={toggles ? open : undefined}
      onClick={toggles ? toggle : undefined}
      onKeyDown={
        toggles
          ? (event: KeyboardEvent<HTMLSpanElement>) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                toggle();
              }
            }
          : undefined
      }
    >
      {text}
    </span>
  );
}
