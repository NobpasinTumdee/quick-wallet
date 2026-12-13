import { type FormEvent, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button, Field, Input, Modal, Textarea } from '../ui';
import { cx } from '../../lib/format';
import { type DateKey, isKey, minutesOf, timeOfMinutes } from '../../lib/calendar/dates';
import {
  type EventFields,
  eventCharsLeft,
  formatEventText,
  parseEventText,
  titleLooksTimed,
} from '../../lib/calendar/eventText';
import type { InboxItem } from '../../types';

export interface EventSave {
  text: string;
  dueDate: DateKey;
}

interface Draft {
  title: string;
  date: DateKey;
  timed: boolean;
  start: string;
  end: string;
  description: string;
}

function draftOf(event: InboxItem | null, date: DateKey, startAt: string | null): Draft {
  if (!event) {
    const start = minutesOf(startAt);
    if (start === null) return { title: '', date, timed: false, start: '09:00', end: '', description: '' };
    /* A clicked slot: that half-hour, one hour long (no end when that would pass midnight). */
    const end = start + 60 < 24 * 60 ? timeOfMinutes(start + 60) : '';
    return { title: '', date, timed: true, start: timeOfMinutes(start), end, description: '' };
  }
  const fields = parseEventText(event.text);
  return {
    title: fields.title,
    date: isKey(event.dueDate) ? event.dueDate : date,
    timed: fields.start !== null,
    start: fields.start ?? '09:00',
    end: fields.end ?? '',
    description: fields.description,
  };
}

function fieldsOf(draft: Draft): EventFields {
  return {
    start: draft.timed && draft.start ? draft.start : null,
    end: draft.timed && draft.start && draft.end ? draft.end : null,
    title: draft.title,
    description: draft.description,
  };
}

/**
 * Add or edit a calendar event: an Inbox `note` with a due date. Title, time
 * and description share the Inbox's 200 characters, so the counter counts the
 * text exactly as it will be stored (see lib/calendar/eventText).
 */
export function EventForm({
  open,
  event,
  date,
  startAt = null,
  onClose,
  onSave,
  onDelete,
}: {
  open: boolean;
  /** The Inbox row being edited, or null for a new event. */
  event: InboxItem | null;
  /** The day a new event starts on. */
  date: DateKey;
  /** A new event's start (`HH:MM`), from a clicked time slot; it then lasts an hour. */
  startAt?: string | null;
  onClose: () => void;
  onSave: (save: EventSave) => void;
  onDelete?: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<Draft>(() => draftOf(event, date, startAt));
  const [tried, setTried] = useState(false);

  /* A fresh draft each time the form opens on something. */
  useEffect(() => {
    if (open) {
      setDraft(draftOf(event, date, startAt));
      setTried(false);
    }
  }, [open, event, date, startAt]);

  const patch = (next: Partial<Draft>) => setDraft((current) => ({ ...current, ...next }));

  const fields = fieldsOf(draft);
  const left = eventCharsLeft(fields);
  const title = draft.title.trim();

  const error = !title
    ? t('calendar.titleRequired')
    : !draft.timed && titleLooksTimed(title)
      ? t('calendar.titleLooksTimed')
      : draft.timed && draft.end && draft.end <= draft.start
        ? t('calendar.endBeforeStart')
        : null;
  const valid = !error && left >= 0 && isKey(draft.date) && (!draft.timed || Boolean(draft.start));

  function submit(submitEvent: FormEvent) {
    submitEvent.preventDefault();
    setTried(true);
    if (!valid) return;
    onSave({ text: formatEventText(fields), dueDate: draft.date });
  }

  const formId = 'cal-event-form';

  return (
    <Modal
      open={open}
      width={460}
      title={event ? t('calendar.editEvent') : t('calendar.newEvent')}
      onClose={onClose}
      footer={
        <>
          {onDelete && (
            <Button variant="ghost" className="cal-event-delete" onClick={onDelete}>
              {t('calendar.deleteEvent')}
            </Button>
          )}
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" form={formId} variant="primary">
            {t('common.save')}
          </Button>
        </>
      }
    >
      <form id={formId} className="stack cal-event-form" onSubmit={submit} noValidate>
        <Field label={t('calendar.eventTitle')} error={tried && error === t('calendar.titleRequired') ? error : undefined}>
          <Input
            value={draft.title}
            data-autofocus
            enterKeyHint="done"
            onChange={(change) => patch({ title: change.target.value })}
            aria-invalid={tried && Boolean(error) ? true : undefined}
          />
        </Field>

        <Field label={t('calendar.eventDate')}>
          <Input type="date" value={draft.date} required onChange={(change) => patch({ date: change.target.value })} />
        </Field>

        <label className="cal-event-toggle">
          <input type="checkbox" checked={draft.timed} onChange={(change) => patch({ timed: change.target.checked })} />
          <span>{t('calendar.eventTimed')}</span>
        </label>

        {draft.timed && (
          <div className="cal-event-times">
            <Field label={t('calendar.eventStart')}>
              <Input type="time" value={draft.start} required onChange={(change) => patch({ start: change.target.value })} />
            </Field>
            <Field label={t('calendar.eventEnd')}>
              <Input type="time" value={draft.end} onChange={(change) => patch({ end: change.target.value })} />
            </Field>
          </div>
        )}

        <Field label={t('calendar.eventDescription')}>
          <Textarea rows={3} value={draft.description} onChange={(change) => patch({ description: change.target.value })} />
        </Field>

        {tried && error && error !== t('calendar.titleRequired') && (
          <p className="field-error" role="alert">
            {error}
          </p>
        )}

        <p className={cx('cal-event-count', left < 0 && 'is-over')} aria-live="polite">
          {left >= 0 ? t('calendar.charsLeft', { count: left }) : t('calendar.charsOver', { count: -left })}
          <span className="cal-event-where"> · {t('calendar.eventStoredInInbox')}</span>
        </p>
      </form>
    </Modal>
  );
}
