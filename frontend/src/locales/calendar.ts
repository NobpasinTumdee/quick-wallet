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

  // Month bar and day sheet: a month at the row limit
  truncatedMonth: 'Showing the latest 500 transactions of this month, as Activity does. Totals may be missing older ones.',
  truncatedShort: 'Latest 500 only',

  // Day sheet
  dayTotals: 'Money on this day',
  dayEmpty: 'Nothing on this day.',
  dayItems: 'On this day',
  showMore: 'Show {{count}} more',
  previousDay: 'Previous day',
  nextDay: 'Next day',
  addTransaction: 'Add transaction',
  addEvent: 'Add event',
  openIn: 'Open in {{page}}',
  editTransaction: 'Edit transaction',
  editEvent: 'Edit event',
  recurringDrift: 'Set for day {{day}}. After a shorter month the next dates stay on the earlier day — the same dates the Recurring page shows.',

  // Event form (stored in the Inbox as a dated note)
  newEvent: 'New event',
  eventTitle: 'Title',
  eventDate: 'Date',
  eventTimed: 'Set a time',
  eventStart: 'Starts',
  eventEnd: 'Ends (optional)',
  eventDescription: 'Description (optional)',
  eventStoredInInbox: 'Saved in your Inbox as a dated note.',
  charsLeft_one: '{{count}} character left',
  charsLeft_other: '{{count}} characters left',
  charsOver_one: '{{count}} character too many',
  charsOver_other: '{{count}} characters too many',
  titleRequired: 'Give the event a title.',
  titleLooksTimed: 'A title that starts with a time would be read as the event time. Turn on "Set a time" instead, or start the title with a word.',
  endBeforeStart: 'The end must be after the start.',
  markDone: 'Mark as done',
  markNotDone: 'Mark as not done',
  deleteEventTitle: 'Delete this event?',
  deleteEventBody: 'It is removed from the calendar and from the Inbox. This cannot be undone.',
  deleteEvent: 'Delete event',

  // Week and Day views
  previousWeek: 'Previous week',
  nextWeek: 'Next week',
  weekSummary: 'Week totals',
  daySummary: 'Day totals',
  weekGrid: 'Week of {{range}}',
  dayGrid: 'Day: {{date}}',

  // Year view
  previousYear: 'Previous year',
  nextYear: 'Next year',
  yearSummary: 'Year totals',
  openMonth: 'Open {{month}}',
  yearMetric: 'Shade days by',
  metricExpense: 'Expense',
  metricIncome: 'Income',
  metricNet: 'Net',
  legendLess: 'Less',
  legendMore: 'More',
  legendNetOut: 'Spent more',
  legendNetIn: 'Earned more',
  yearFallback: 'This year has more rows than one request returns, so it was loaded month by month.',

  // Week and Day: click an empty slot
  addEventAt: 'Add an event at {{time}}',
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

  // Month bar and day sheet: a month at the row limit
  truncatedMonth: 'แสดงเฉพาะ 500 รายการล่าสุดของเดือนนี้ เหมือนหน้ารายการ ยอดรวมอาจขาดรายการที่เก่ากว่า',
  truncatedShort: 'เฉพาะ 500 รายการล่าสุด',

  // Day sheet
  dayTotals: 'เงินในวันนี้',
  dayEmpty: 'ไม่มีอะไรในวันนี้',
  dayItems: 'ในวันนี้',
  showMore: 'แสดงอีก {{count}} รายการ',
  previousDay: 'วันก่อนหน้า',
  nextDay: 'วันถัดไป',
  addTransaction: 'เพิ่มรายการ',
  addEvent: 'เพิ่มนัดหมาย',
  openIn: 'เปิดใน{{page}}',
  editTransaction: 'แก้ไขรายการ',
  editEvent: 'แก้ไขนัดหมาย',
  recurringDrift: 'ตั้งไว้วันที่ {{day}} หลังเดือนที่สั้นกว่า วันครบกำหนดถัดไปจะอยู่ที่วันที่เร็วกว่า ตรงกับวันที่ในหน้ารายจ่ายประจำ',

  // Event form (stored in the Inbox as a dated note)
  newEvent: 'นัดหมายใหม่',
  eventTitle: 'ชื่อ',
  eventDate: 'วันที่',
  eventTimed: 'ระบุเวลา',
  eventStart: 'เริ่ม',
  eventEnd: 'สิ้นสุด (ไม่บังคับ)',
  eventDescription: 'รายละเอียด (ไม่บังคับ)',
  eventStoredInInbox: 'บันทึกไว้ในกล่องขาเข้าเป็นบันทึกที่มีวันที่',
  charsLeft_one: 'เหลืออีก {{count}} ตัวอักษร',
  charsLeft_other: 'เหลืออีก {{count}} ตัวอักษร',
  charsOver_one: 'เกินมา {{count}} ตัวอักษร',
  charsOver_other: 'เกินมา {{count}} ตัวอักษร',
  titleRequired: 'ใส่ชื่อนัดหมาย',
  titleLooksTimed: 'ชื่อที่ขึ้นต้นด้วยเวลาจะถูกอ่านเป็นเวลานัดหมาย ให้เปิด "ระบุเวลา" แทน หรือขึ้นต้นชื่อด้วยคำ',
  endBeforeStart: 'เวลาสิ้นสุดต้องอยู่หลังเวลาเริ่ม',
  markDone: 'ทำเครื่องหมายว่าเสร็จแล้ว',
  markNotDone: 'ทำเครื่องหมายว่ายังไม่เสร็จ',
  deleteEventTitle: 'ลบนัดหมายนี้?',
  deleteEventBody: 'นัดหมายจะถูกลบออกจากปฏิทินและกล่องขาเข้า และย้อนกลับไม่ได้',
  deleteEvent: 'ลบนัดหมาย',

  // Week and Day views
  previousWeek: 'สัปดาห์ก่อน',
  nextWeek: 'สัปดาห์ถัดไป',
  weekSummary: 'ยอดรวมสัปดาห์',
  daySummary: 'ยอดรวมวัน',
  weekGrid: 'สัปดาห์ {{range}}',
  dayGrid: 'วัน: {{date}}',

  // Year view
  previousYear: 'ปีก่อน',
  nextYear: 'ปีถัดไป',
  yearSummary: 'ยอดรวมทั้งปี',
  openMonth: 'เปิด{{month}}',
  yearMetric: 'ไล่สีวันตาม',
  metricExpense: 'รายจ่าย',
  metricIncome: 'รายรับ',
  metricNet: 'สุทธิ',
  legendLess: 'น้อย',
  legendMore: 'มาก',
  legendNetOut: 'จ่ายมากกว่า',
  legendNetIn: 'รับมากกว่า',
  yearFallback: 'ปีนี้มีรายการมากกว่าที่โหลดได้ในครั้งเดียว จึงโหลดทีละเดือน',

  // Week and Day: click an empty slot
  addEventAt: 'เพิ่มนัดหมายเวลา {{time}}',
};

let registered = false;

export function registerCalendarStrings(): void {
  if (registered) return;
  registered = true;
  for (const [language, strings] of [['en', calendarEn], ['th', calendarTh]] as const) {
    i18n.addResourceBundle(language, 'translation', { calendar: strings }, true, false);
  }
}
