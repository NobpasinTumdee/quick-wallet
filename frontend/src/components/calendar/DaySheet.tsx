import { CalendarPlus, Check, ChevronLeft, ChevronRight, History, Plus } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ConfirmDialog } from '../ConfirmDialog';
import { Icon } from '../Icon';
import { TransactionForm, type TransactionPayload } from '../TransactionForm';
import { Button, InfoTip, Modal } from '../ui';
import { EventForm, type EventSave } from './EventForm';
import { KIND_LABEL, MONEY_SOURCES, SOURCE_ICON, SOURCE_LABEL } from './sourceMeta';
import { useCacheKeys } from './useCalendarData';
import type { CellFormat } from './MonthView';
import { useExcelDB } from '../../hooks/useExcelDB';
import { cx } from '../../lib/format';
import { NAV_LABEL_KEYS } from '../../lib/navLabels';
import { whenHistorySettled } from '../../lib/overlayStack';
import { type Route, openPlanning, openRoute } from '../../lib/router';
import type { DateKey } from '../../lib/calendar/dates';
import { type DayData, visibleItems } from '../../lib/calendar/dayIndex';
import { type CalendarItem, type CalendarSource, inTimeOrder, startOf } from '../../lib/calendar/items';
import { useMoneyFormatter } from '../../state/SettingsContext';
import type { InboxItem, Transaction, WalletBalance } from '../../types';

/** Rows drawn at once; a busy day adds the rest a page at a time. */
const PAGE = 100;

/** Where an item that is not edited here opens. */
function destination(entry: CalendarItem): { route: Route; query?: Record<string, string> } | null {
  const { kind, id } = entry.ref;
  switch (kind) {
    case 'subscription':
      return { route: 'subscriptions', query: { focus: id } };
    case 'wallet':
      return { route: 'cards', query: { focus: id } };
    case 'debt':
      return { route: 'debt', query: { focus: id } };
    case 'split':
      return { route: 'splits', query: { focus: id } };
    case 'goal':
      return { route: 'goals', query: { focus: id } };
    case 'note':
      return { route: 'notes' };
    case 'investment':
      return { route: 'investments' };
    case 'planItem':
    case 'milestone':
    case 'project':
      return { route: 'planning' };
    case 'inbox':
      return entry.source === 'inbox' ? { route: 'dashboard' } : null;
    default:
      return null;
  }
}

type TxEditor = { mode: 'new' } | { mode: 'edit'; tx: Transaction } | null;
type EventEditor = { event: InboxItem | null } | null;

/**
 * Everything on one day: its money (the same totals as the month cell and as
 * Activity), every item from the sources that are on, and the two things a
 * day invites — a transaction dated that day and an event on it.
 *
 * Transactions and events are edited here, in the app's ordinary forms, with
 * the shared optimistic writes (the change shows at once; a failed write
 * rolls back with a toast). Everything else opens its own page.
 */
export function DaySheet({
  dayKey,
  day,
  on,
  truncated,
  format,
  transactions,
  inbox,
  onClose,
  onStep,
  onToggleDone,
  byRecorded,
}: {
  /** The open day, or null when the sheet is closed. */
  dayKey: DateKey | null;
  day: DayData;
  on: Readonly<Record<CalendarSource, boolean>>;
  /** The day's month came back at the row limit. */
  truncated: boolean;
  format: CellFormat;
  transactions: readonly Transaction[];
  /** Inbox rows with any pending done / not done already applied. */
  inbox: readonly InboxItem[];
  onClose: () => void;
  onStep: (delta: number) => void;
  /** Done / not done; the page shows it at once everywhere (see CalendarPage). */
  onToggleDone: (event: InboxItem) => void;
  /** Transactions at their recorded time (the Filters switch): they sort by it and show it. */
  byRecorded: boolean;
}) {
  const { t } = useTranslation();
  const money = useMoneyFormatter();
  const open = dayKey !== null;

  const [limit, setLimit] = useState(PAGE);
  const [txEditor, setTxEditor] = useState<TxEditor>(null);
  const [eventEditor, setEventEditor] = useState<EventEditor>(null);
  const [deleting, setDeleting] = useState<InboxItem | null>(null);

  /* The control that opened a form inside the sheet: focus goes back to it when the form closes. */
  const opener = useRef<HTMLElement | null>(null);
  const remember = () => {
    opener.current = document.activeElement as HTMLElement | null;
  };
  const restore = () => {
    const target = opener.current;
    window.setTimeout(() => {
      const lost = !document.activeElement || document.activeElement === document.body;
      if (lost && target?.isConnected) target.focus({ preventScroll: true });
    }, 0);
  };
  /* Whatever closed last (a form, the delete confirm, a deleted row's opener), focus never stays lost
     behind an open sheet: Escape and Tab only work from inside it. */
  const innerOpen = txEditor !== null || eventEditor !== null || deleting !== null;
  useEffect(() => {
    if (!open || innerOpen) return undefined;
    const timer = window.setTimeout(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      document.querySelector<HTMLElement>('.cal-sheet .cal-sheet-bar button')?.focus({ preventScroll: true });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [open, innerOpen]);

  const closeTx = () => {
    setTxEditor(null);
    restore();
  };
  const closeEvent = () => {
    setEventEditor(null);
    restore();
  };

  useEffect(() => setLimit(PAGE), [dayKey]);

  /* Writers only: nothing is fetched by these two (enabled: false). */
  const txWrites = useExcelDB<Transaction>('transactions', undefined, { enabled: false });
  const inboxWrites = useExcelDB<InboxItem>('inbox', undefined, { enabled: false });

  /* The transaction form needs wallets; loaded (if not cached) only while it is open. */
  const [walletEntry] = useCacheKeys(txEditor ? ['/api/wallets'] : []);
  const wallets = useMemo(
    () => (Array.isArray(walletEntry?.data) ? (walletEntry.data as WalletBalance[]).filter((w) => !w.archived) : []),
    [walletEntry?.data],
  );

  /* By time of day: timed first in time order, then the rest. */
  const items = useMemo(() => inTimeOrder(visibleItems(day, on), byRecorded), [day, on, byRecorded]);
  const shown = items.slice(0, limit);
  const { income, expense, net } = day.totals;
  const hasMoney = day.totals.count > 0;

  function leaveTo(target: { route: Route; query?: Record<string, string> }, entry: CalendarItem) {
    onClose();
    const go = () => {
      if (target.route === 'planning') openPlanning(entry.ref.parentId ?? null, entry.ref.kind === 'planItem' ? entry.ref.id : null);
      else openRoute(target.route, target.query);
    };
    window.setTimeout(() => whenHistorySettled(go), 0);
  }

  function openItem(entry: CalendarItem) {
    remember();
    if (entry.ref.kind === 'transaction') {
      const tx = transactions.find((row) => row.id === entry.ref.id);
      if (tx) setTxEditor({ mode: 'edit', tx });
      return;
    }
    if (entry.source === 'event') {
      const event = inbox.find((row) => row.id === entry.ref.id);
      if (event) setEventEditor({ event });
      return;
    }
    const target = destination(entry);
    if (target) leaveTo(target, entry);
  }

  /* Optimistic, as on Activity: the form closes at once; a failure rolls back with a toast. */
  function saveTransaction(payload: TransactionPayload) {
    const pending =
      txEditor?.mode === 'edit' ? txWrites.update(txEditor.tx.id, payload) : txWrites.create(payload);
    closeTx();
    pending.catch(() => undefined);
    return Promise.resolve();
  }

  function saveEvent(save: EventSave) {
    const editing = eventEditor?.event ?? null;
    const pending = editing
      ? inboxWrites.update(editing.id, { text: save.text, dueDate: save.dueDate })
      : inboxWrites.create({ text: save.text, amount: 0, dueDate: save.dueDate, type: 'note' });
    closeEvent();
    pending.catch(() => undefined);
  }

  function confirmDelete() {
    const target = deleting;
    setDeleting(null);
    setEventEditor(null);
    if (target) inboxWrites.remove(target.id).catch(() => undefined);
  }

  const title = dayKey ? format.longDate(dayKey) : '';

  return (
    <>
      <Modal open={open} width={560} title={title} onClose={onClose} className="cal-sheet">
        <div className="cal-sheet-bar">
          <span className="cal-sheet-steps">
            <button type="button" className="cal-step" aria-label={t('calendar.previousDay')} onClick={() => onStep(-1)}>
              <Icon icon={ChevronLeft} size="sm" />
            </button>
            <button type="button" className="cal-step" aria-label={t('calendar.nextDay')} onClick={() => onStep(1)}>
              <Icon icon={ChevronRight} size="sm" />
            </button>
          </span>
          <Button
            size="sm"
            onClick={() => {
              remember();
              setEventEditor({ event: null });
            }}
          >
            <Icon icon={CalendarPlus} size="sm" />
            {t('calendar.addEvent')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              remember();
              setTxEditor({ mode: 'new' });
            }}
          >
            <Icon icon={Plus} size="sm" />
            {t('calendar.addTransaction')}
          </Button>
        </div>

        {hasMoney && (
          <dl className="cal-sheet-totals" aria-label={t('calendar.dayTotals')}>
            <div>
              <dt>{t('calendar.monthIncome')}</dt>
              <dd className="cal-in">{money(income)}</dd>
            </div>
            <div>
              <dt>{t('calendar.monthExpense')}</dt>
              <dd className="cal-out">{money(expense)}</dd>
            </div>
            <div>
              <dt>{t('calendar.monthNet')}</dt>
              <dd className={net < 0 ? 'cal-out' : 'cal-in'}>{money(net, { signed: true })}</dd>
            </div>
          </dl>
        )}
        {truncated && <p className="cal-truncated">{t('calendar.truncatedMonth')}</p>}

        {items.length === 0 ? (
          <p className="cal-sheet-empty">{t('calendar.dayEmpty')}</p>
        ) : (
          <ul className="cal-sheet-list" aria-label={t('calendar.dayItems')}>
            {shown.map((entry) => {
              const event = entry.source === 'event' ? inbox.find((row) => row.id === entry.ref.id) : undefined;
              const done = event ? event.status === 'resolved' : entry.done;
              const target = destination(entry);
              const page = target ? t(NAV_LABEL_KEYS[target.route]) : '';
              const at = startOf(entry, byRecorded);
              const recorded = at !== null && entry.start === null;
              return (
                <li key={entry.id} className={cx('cal-row', `cal-src-${entry.source}`, done && 'is-done')}>
                  <button
                    type="button"
                    className="cal-row-main"
                    onClick={() => openItem(entry)}
                    title={
                      entry.ref.kind === 'transaction'
                        ? t('calendar.editTransaction')
                        : event
                          ? t('calendar.editEvent')
                          : page
                            ? t('calendar.openIn', { page })
                            : undefined
                    }
                  >
                    <span
                      className={cx('cal-row-time', !at && 'is-allday', recorded && 'is-recorded')}
                      title={recorded ? t('calendar.recordedAt', { time: at }) : undefined}
                    >
                      {recorded ? (
                        <>
                          <span className="sr-only">{t('calendar.recordedAt', { time: at })}</span>
                          <span aria-hidden="true">{at}</span>
                          <Icon icon={History} size="sm" />
                        </>
                      ) : entry.start ? (
                        <>
                          {entry.start}
                          {entry.end && <span className="cal-row-time-end">{entry.end}</span>}
                        </>
                      ) : (
                        t('calendar.allDay')
                      )}
                    </span>
                    <span className="cal-row-icon" aria-hidden="true">
                      <Icon icon={SOURCE_ICON[entry.source]} size="sm" />
                    </span>
                    <span className="cal-row-text">
                      <span className="cal-row-title">{entry.title || t(SOURCE_LABEL[entry.source])}</span>
                      <span className="cal-row-meta">
                        {entry.overdue && <span className="cal-flag is-overdue">{t('calendar.overdue')}</span>}
                        {entry.kindLabel && <span>{t(KIND_LABEL[entry.kindLabel])}</span>}
                        {!entry.kindLabel && !MONEY_SOURCES.has(entry.source) && <span>{t(SOURCE_LABEL[entry.source])}</span>}
                        {entry.planned && !entry.overdue && <span className="cal-flag">{t('calendar.planned')}</span>}
                        {entry.scheduled && <span className="cal-flag">{t('calendar.scheduled')}</span>}
                        {done && <span className="cal-flag">{t('calendar.done')}</span>}
                        {entry.detail && entry.source !== 'event' && <span className="cal-row-detail">{entry.detail}</span>}
                      </span>
                      {entry.source === 'event' && entry.detail && <span className="cal-row-desc">{entry.detail}</span>}
                    </span>
                    {entry.amount !== null && entry.amount !== 0 && (
                      <span
                        className={cx(
                          'cal-row-amount',
                          entry.source === 'transfer' || entry.source === 'investment'
                            ? ''
                            : entry.amount > 0
                              ? 'cal-in'
                              : 'cal-out',
                        )}
                      >
                        {entry.source === 'transfer' ? money(Math.abs(entry.amount)) : money(entry.amount, { signed: true })}
                      </span>
                    )}
                  </button>
                  {entry.driftFromDay !== undefined && (
                    <InfoTip
                      className="cal-row-tip"
                      label="≈"
                      text={t('calendar.recurringDrift', { day: entry.driftFromDay })}
                    />
                  )}
                  {event && (
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={done}
                      className={cx('cal-row-check', done && 'is-checked')}
                      aria-label={done ? t('calendar.markNotDone') : t('calendar.markDone')}
                      title={done ? t('calendar.markNotDone') : t('calendar.markDone')}
                      onClick={() => onToggleDone(event)}
                    >
                      <Icon icon={Check} size="sm" />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {items.length > limit && (
          <Button className="cal-sheet-more" onClick={() => setLimit((n) => n + PAGE)}>
            {t('calendar.showMore', { count: Math.min(PAGE, items.length - limit) })}
          </Button>
        )}
      </Modal>

      <TransactionForm
        key={txEditor?.mode === 'edit' ? txEditor.tx.id : `new:${dayKey}`}
        /* Opens once wallets are in: the form picks its default wallet as it opens. */
        open={txEditor !== null && walletEntry?.data !== undefined}
        wallets={wallets}
        transaction={txEditor?.mode === 'edit' ? txEditor.tx : undefined}
        prefill={txEditor?.mode === 'new' && dayKey ? { date: dayKey } : undefined}
        busy={txWrites.mutating}
        onClose={closeTx}
        onSubmit={saveTransaction}
      />

      <EventForm
        open={eventEditor !== null}
        event={eventEditor?.event ?? null}
        date={dayKey ?? ''}
        onClose={closeEvent}
        onSave={saveEvent}
        onDelete={eventEditor?.event ? () => setDeleting(eventEditor.event) : undefined}
      />

      <ConfirmDialog
        open={deleting !== null}
        title={t('calendar.deleteEventTitle')}
        body={t('calendar.deleteEventBody')}
        confirmLabel={t('common.delete')}
        onConfirm={confirmDelete}
        onClose={() => setDeleting(null)}
      />
    </>
  );
}
