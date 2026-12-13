import { useTranslation } from 'react-i18next';

import { Icon } from '../Icon';
import { Button, Modal, Segmented } from '../ui';
import { cx } from '../../lib/format';
import { CALENDAR_SOURCES, type CalendarSource, DEFAULT_SOURCE_ON } from '../../lib/calendar/items';
import type { WeekStartPref } from '../../lib/calendar/prefs';
import { SOURCE_ICON, SOURCE_LABEL } from './sourceMeta';

type WeekChoice = 'auto' | 'sun' | 'mon';
const toChoice = (pref: WeekStartPref): WeekChoice => (pref === 0 ? 'sun' : pref === 1 ? 'mon' : 'auto');
const fromChoice = (choice: WeekChoice): WeekStartPref => (choice === 'sun' ? 0 : choice === 'mon' ? 1 : 'auto');

/**
 * Filters and legend in one: every source with its colour and icon (the same
 * as its chips), how many items it has in what is on screen, and a switch.
 * Week start lives here too. Changes apply at once and are saved with the
 * person's calendar prefs (synced across devices).
 */
export function FilterSheet({
  open,
  on,
  counts,
  rangeLabel,
  weekStart,
  byRecorded,
  onToggle,
  onReset,
  onWeekStart,
  onByRecorded,
  onClose,
}: {
  open: boolean;
  on: Readonly<Record<CalendarSource, boolean>>;
  counts: Partial<Record<CalendarSource, number>>;
  /** What the counts cover: "this month", "this week"… */
  rangeLabel: string;
  weekStart: WeekStartPref;
  onToggle: (source: CalendarSource, value: boolean) => void;
  onReset: () => void;
  onWeekStart: (value: WeekStartPref) => void;
  /** Week and Day: transactions at their recorded time. */
  byRecorded: boolean;
  onByRecorded: (value: boolean) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const changed = CALENDAR_SOURCES.some((source) => on[source] !== DEFAULT_SOURCE_ON[source]);

  return (
    <Modal
      open={open}
      title={t('calendar.filters')}
      onClose={onClose}
      className="cal-filters"
      footer={
        <>
          <Button variant="secondary" onClick={onReset} disabled={!changed}>
            {t('calendar.filtersReset')}
          </Button>
          <Button onClick={onClose}>{t('calendar.filtersDone')}</Button>
        </>
      }
    >
      <fieldset className="cal-filter-group">
        <legend>{t('calendar.filtersShow', { range: rangeLabel })}</legend>
        <ul className="cal-filter-list">
          {CALENDAR_SOURCES.map((source) => {
            const count = counts[source] ?? 0;
            const label = t(SOURCE_LABEL[source]);
            return (
              <li key={source}>
                <label className={cx('cal-filter-row', `cal-src-${source}`, !on[source] && 'is-off')}>
                  <input
                    type="checkbox"
                    checked={on[source]}
                    onChange={(event) => onToggle(source, event.target.checked)}
                  />
                  <span className="cal-filter-swatch" aria-hidden="true">
                    <Icon icon={SOURCE_ICON[source]} size="sm" />
                  </span>
                  <span className="cal-filter-name">{label}</span>
                  <span className="cal-filter-count">
                    {on[source] ? t('calendar.filterCount', { count }) : t('calendar.filterHidden')}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
        <p className="cal-filter-note">{t('calendar.filtersNote')}</p>
      </fieldset>

      <div className="cal-filter-group">
        <p className="cal-filter-heading" id="cal-week-start">
          {t('calendar.weekStartsOn')}
        </p>
        <Segmented<WeekChoice>
          value={toChoice(weekStart)}
          options={[
            { value: 'auto', label: t('calendar.weekStartAuto') },
            { value: 'sun', label: t('calendar.weekStartSunday') },
            { value: 'mon', label: t('calendar.weekStartMonday') },
          ]}
          onChange={(choice) => onWeekStart(fromChoice(choice))}
          ariaLabel={t('calendar.weekStartsOn')}
        />
      </div>

      <div className="cal-filter-group">
        <label className="sub-share-toggle cal-filter-switch">
          <input
            type="checkbox"
            role="switch"
            checked={byRecorded}
            aria-describedby="cal-by-recorded-hint"
            onChange={(event) => onByRecorded(event.target.checked)}
          />
          <span className="sub-share-track" aria-hidden="true" />
          <span className="sub-share-label">
            <strong>{t('calendar.placeByRecorded')}</strong>
            <small id="cal-by-recorded-hint">{t('calendar.placeByRecordedHint')}</small>
          </span>
        </label>
      </div>
    </Modal>
  );
}
