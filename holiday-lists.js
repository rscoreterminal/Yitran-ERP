/*
 * Seed holiday data for calendar year 2026.
 * Tripura State dates are from the 2026 Tripura public holiday schedule.
 * Central dates are compulsory holidays for Central Government offices in Tripura.
 * Review government notifications before using this demo for payroll or leave policy.
 */
const DAYMARK_HOLIDAY_LISTS = {
  year: 2026,
  lists: [
    {
      name: 'Tripura State',
      source: 'https://hrengage.ai/holiday-list/tripura/2026',
      holidays: [
        { date: '2026-01-23', name: 'Birthday of Netaji Subhash Chandra Bose' },
        { date: '2026-01-26', name: 'Republic Day' },
        { date: '2026-03-04', name: 'Holi' },
        { date: '2026-03-21', name: 'Id-ul-Fitr' },
        { date: '2026-04-14', name: 'Biju / Buisu Festival' },
        { date: '2026-04-15', name: 'Bengali New Year' },
        { date: '2026-04-21', name: 'Garia Puja' },
        { date: '2026-05-01', name: 'Buddha Purnima' },
        { date: '2026-05-26', name: 'Birthday of Kazi Nazrul Islam' },
        { date: '2026-05-27', name: 'Id-ul-Zuha (Bakrid)' },
        { date: '2026-06-26', name: 'Muharram' },
        { date: '2026-07-22', name: 'Kharchi Puja' },
        { date: '2026-08-04', name: 'Ker Puja' },
        { date: '2026-08-15', name: 'Independence Day' },
        { date: '2026-08-19', name: 'Birthday of Maharaja Bir Bikram Kishore Manikya Bahadur' },
        { date: '2026-10-02', name: 'Mahatma Gandhi Jayanti' },
        { date: '2026-10-17', name: 'Maha Saptami' },
        { date: '2026-10-19', name: 'Maha Ashtami' },
        { date: '2026-10-20', name: 'Maha Navami' },
        { date: '2026-10-21', name: 'Vijaya Dashami' },
        { date: '2026-10-26', name: 'Laxmi Puja' },
        { date: '2026-11-09', name: 'Diwali' },
        { date: '2026-12-25', name: 'Christmas Day' },
      ],
    },
    {
      name: 'Central Government (Tripura offices)',
      source: 'https://cag.gov.in/uploads/media/SCAN0235-069369b73e445e3-98387662-06937a2e813fa71-91760691.pdf',
      holidays: [
        { date: '2026-01-26', name: 'Republic Day' },
        { date: '2026-03-04', name: 'Holi' },
        { date: '2026-03-21', name: 'Id-ul-Fitr' },
        { date: '2026-03-31', name: 'Mahavir Jayanti' },
        { date: '2026-04-03', name: 'Good Friday' },
        { date: '2026-05-01', name: 'Buddha Purnima' },
        { date: '2026-05-27', name: 'Id-ul-Zuha (Bakrid)' },
        { date: '2026-06-26', name: 'Muharram' },
        { date: '2026-08-15', name: 'Independence Day' },
        { date: '2026-08-26', name: 'Milad-un-Nabi / Id-e-Milad' },
        { date: '2026-09-04', name: 'Janmashtami (Vaishnava)' },
        { date: '2026-10-02', name: 'Mahatma Gandhi’s Birthday' },
        { date: '2026-10-19', name: 'Dussehra (Mahaashtami)' },
        { date: '2026-10-20', name: 'Dussehra' },
        { date: '2026-11-08', name: 'Diwali (Deepavali)' },
        { date: '2026-11-24', name: 'Guru Nanak’s Birthday' },
        { date: '2026-12-25', name: 'Christmas Day' },
      ],
    },
  ],
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = DAYMARK_HOLIDAY_LISTS;
}
if (typeof window !== 'undefined') {
  window.DAYMARK_HOLIDAY_LISTS = DAYMARK_HOLIDAY_LISTS;
}
