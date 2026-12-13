/**
 * The Calendar's strings. `nav.calendar` and `more.calendar` live in en.ts /
 * th.ts (the sidebar and More need them before the page loads); everything
 * else travels with the page's chunk (registerCalendarStrings).
 * types/i18next.d.ts adds calendarEn to the typed key space.
 */

import i18n from '../lib/i18n';

export const calendarEn = {
  subtitle: 'Money, bills, plans and events, day by day',
  today: 'Today',
  previous: 'Previous',
  next: 'Next',
  previousMonth: 'Previous month',
  nextMonth: 'Next month',
  jumpTo: 'Jump to a month: {{period}}',
  views: 'View',
  viewMonth: 'Month',
  viewWeek: 'Week',
  viewYear: 'Year',
  viewDay: 'Day',
  periodChanged: 'Showing {{period}}',
  loadFailed: 'Some of the calendar could not load',
  retry: 'Try again',

  monthIncome: 'Income',
  monthExpense: 'Expenses',
  monthNet: 'Net',
  billsDue: 'Bills still due',
  owedToYou: 'Owed to you',
  monthSummary: 'Month totals',

  more_one: '+{{count}} more',
  more_other: '+{{count}} more',
  moreSources: 'and more',
  transfersOnly_one: '{{count}} transfer',
  transfersOnly_other: '{{count}} transfers',
  dayAria: '{{date}}',
  dayAriaIncome: 'income {{amount}}',
  dayAriaExpense: 'expense {{amount}}',
  dayAriaItems_one: '{{count}} item',
  dayAriaItems_other: '{{count}} items',
  dayAriaToday: 'today',
  weekdays: 'Days of the week',

  sourceIncome: 'Income',
  sourceExpense: 'Expenses',
  sourceTransfer: 'Transfers',
  sourceBill: 'Recurring bills',
  sourceCard: 'Credit cards',
  sourceDebt: 'Debt',
  sourceOwed: 'Owed to you',
  sourcePlanning: 'Planning',
  sourceGoal: 'Goals',
  sourceNote: 'Notes',
  sourceInbox: 'Inbox',
  sourceEvent: 'Events',
  sourceInvestment: 'Investments',

  overdue: 'Overdue',
  planned: 'Planned',
  scheduled: 'Scheduled',
  statementCloses: 'Statement closes',
  paymentDue: 'Payment due',
  goalDeadline: 'Goal deadline',
  goalPurchased: 'Bought',
  milestoneDue: 'Milestone',
  projectDue: 'Project due',
  bought: 'Bought',
  sold: 'Sold',
  done: 'Done',
  allDay: 'All day',
};

export const calendarTh: Record<keyof typeof calendarEn, string> = {
  subtitle: 'เงิน บิล แผนงาน และนัดหมาย ดูเป็นรายวัน',
  today: 'วันนี้',
  previous: 'ก่อนหน้า',
  next: 'ถัดไป',
  previousMonth: 'เดือนก่อน',
  nextMonth: 'เดือนถัดไป',
  jumpTo: 'ไปที่เดือน: {{period}}',
  views: 'มุมมอง',
  viewMonth: 'เดือน',
  viewWeek: 'สัปดาห์',
  viewYear: 'ปี',
  viewDay: 'วัน',
  periodChanged: 'กำลังแสดง {{period}}',
  loadFailed: 'โหลดข้อมูลปฏิทินบางส่วนไม่ได้',
  retry: 'ลองอีกครั้ง',

  monthIncome: 'รายรับ',
  monthExpense: 'รายจ่าย',
  monthNet: 'สุทธิ',
  billsDue: 'บิลที่ยังต้องจ่าย',
  owedToYou: 'คนอื่นค้างคุณ',
  monthSummary: 'ยอดรวมของเดือน',

  more_one: '+อีก {{count}}',
  more_other: '+อีก {{count}}',
  moreSources: 'และอื่น ๆ',
  transfersOnly_one: 'โอน {{count}} รายการ',
  transfersOnly_other: 'โอน {{count}} รายการ',
  dayAria: '{{date}}',
  dayAriaIncome: 'รายรับ {{amount}}',
  dayAriaExpense: 'รายจ่าย {{amount}}',
  dayAriaItems_one: '{{count}} รายการ',
  dayAriaItems_other: '{{count}} รายการ',
  dayAriaToday: 'วันนี้',
  weekdays: 'วันในสัปดาห์',

  sourceIncome: 'รายรับ',
  sourceExpense: 'รายจ่าย',
  sourceTransfer: 'การโอน',
  sourceBill: 'รายจ่ายประจำ',
  sourceCard: 'บัตรเครดิต',
  sourceDebt: 'หนี้สิน',
  sourceOwed: 'คนอื่นค้างคุณ',
  sourcePlanning: 'วางแผน',
  sourceGoal: 'เป้าหมาย',
  sourceNote: 'บันทึก',
  sourceInbox: 'กล่องขาเข้า',
  sourceEvent: 'นัดหมาย',
  sourceInvestment: 'การลงทุน',

  overdue: 'เลยกำหนด',
  planned: 'ตามแผน',
  scheduled: 'ตั้งเวลาไว้',
  statementCloses: 'วันตัดรอบบัตร',
  paymentDue: 'ครบกำหนดชำระ',
  goalDeadline: 'กำหนดเป้าหมาย',
  goalPurchased: 'ซื้อแล้ว',
  milestoneDue: 'หมุดหมาย',
  projectDue: 'โปรเจกต์ครบกำหนด',
  bought: 'ซื้อ',
  sold: 'ขาย',
  done: 'เสร็จแล้ว',
  allDay: 'ทั้งวัน',
};

let registered = false;

export function registerCalendarStrings(): void {
  if (registered) return;
  registered = true;
  for (const [language, strings] of [['en', calendarEn], ['th', calendarTh]] as const) {
    i18n.addResourceBundle(language, 'translation', { calendar: strings }, true, false);
  }
}
