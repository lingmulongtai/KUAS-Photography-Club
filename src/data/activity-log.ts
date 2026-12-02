/**
 * The club's activity log, oldest first, as confirmed by the club (photo outings, events,
 * festivals and recruiting). `trip` links an entry to its photo roll in src/content/trips/
 * when the club has published photos from it.
 */
export type ActivityKind = 'outing' | 'member-outing' | 'event' | 'festival' | 'camp' | 'welcome' | 'recruiting';

export interface Activity {
  /** First day, YYYY-MM-DD. */
  date: string;
  /** Last day for multi-day activities, YYYY-MM-DD. */
  end?: string;
  kind: ActivityKind;
  /** Outing number (第N回撮影会, or 第N回個人企画撮影会 for member-planned outings). */
  outing?: number;
  title: { ja: string; en: string };
  /** Places or highlights, as listed by the club. */
  detail?: { ja: string; en: string };
  /** Slug of the photo roll from this activity. */
  trip?: string;
}

export const ACTIVITY_KIND_LABEL: Record<ActivityKind, { ja: string; en: string }> = {
  outing: { ja: '撮影会', en: 'Photo outing' },
  'member-outing': { ja: '個人企画撮影会', en: 'Member-planned outing' },
  event: { ja: 'イベント撮影', en: 'Event photography' },
  festival: { ja: '学園祭', en: 'Campus festival' },
  camp: { ja: '合宿', en: 'Club trip' },
  welcome: { ja: '新歓', en: 'Welcome party' },
  recruiting: { ja: '部員勧誘', en: 'Recruiting' },
};

const outing = (n: number, date: string, ja: string, en: string, trip?: string): Activity => ({
  date, kind: 'outing', outing: n,
  title: { ja: `第${n}回撮影会`, en: `Photo outing #${n}` },
  detail: { ja, en },
  ...(trip ? { trip } : {}),
});

export const activityLog: readonly Activity[] = [
  outing(1, '2025-05-01', '箕面公園', 'Minoh Park', '2025-05-01-minoh'),
  outing(2, '2025-05-02', '京都水族館', 'Kyoto Aquarium', 'kyoto-aquarium-umekoji'),
  outing(3, '2025-05-24', '天王寺動物園', 'Tennoji Zoo', 'tennoji-zoo'),
  outing(4, '2025-05-31', '京都府立植物園', 'Kyoto Botanical Gardens', 'kyoto-botanical-garden'),
  outing(5, '2025-07-06', '伊丹空港（千里川土手）', 'Itami Airport (Senri River embankment)', 'itami-senrigawa'),
  outing(6, '2025-08-06', 'BBQ（休暇村近江八幡）', 'Barbecue at Kyukamura Omi-Hachiman', '2025-08-06-omihachiman-bbq'),
  outing(7, '2025-08-17', '建部大社船幸祭花火大会（瀬田川）', 'Takebe Taisha Senko-sai fireworks (Seta River)', '2025-08-17-seta-fireworks'),
  outing(8, '2025-09-12', '貴船・鞍馬', 'Kibune and Kurama', '2025-09-12-kibune-kurama'),
  {
    date: '2025-09-22', kind: 'recruiting',
    title: { ja: '大学秋学期入学生ウェルカムパーティーでの部員勧誘', en: 'Recruiting at the autumn-semester welcome party' },
  },
  outing(9, '2025-10-12', '清水寺、京都写真ミュージアム、円山公園', 'Kiyomizu-dera, a Kyoto photography museum and Maruyama Park', 'kiyomizu-maruyama'),
  {
    date: '2025-10-25', end: '2025-10-26', kind: 'festival',
    title: { ja: '第57回龍尾祭', en: 'The 57th Ryūbi Festival' },
    detail: { ja: 'KUAS Productionsサークルと共同での展示', en: 'A joint exhibition with the KUAS Productions circle' },
  },
  outing(10, '2025-11-01', '宇治、平等院鳳凰堂', 'Uji and the Byodoin Phoenix Hall', '2025-11-01-uji-byodoin'),
  outing(11, '2025-11-22', '南禅寺・永観堂・将軍塚', 'Nanzen-ji, Eikan-do and Shogunzuka', 'nanzenji-eikando-autumn'),
  outing(12, '2025-12-27', '神戸、ポートアイランド、中華街、摩耶山', 'Kobe: Port Island, Chinatown and Mt. Maya', '2025-12-27-kobe'),
  outing(13, '2026-02-21', '伏見稲荷大社・梅小路公園', 'Fushimi Inari Taisha and Umekoji Park', '2026-02-21-fushimi-inari-umekoji'),
  outing(14, '2026-03-15', '京都御苑・京都府庁旧本館', 'Kyoto Gyoen and the old Kyoto Prefectural Office', 'kyoto-gyoen-prefectural-office'),
  outing(15, '2026-04-02', '嵯峨野（嵐山・広沢池・大覚寺）', 'Sagano: Arashiyama, Hirosawa Pond and Daikaku-ji', 'arashiyama-sagano-spring'),
  {
    date: '2026-04-03', kind: 'recruiting',
    title: { ja: '大学入学式での部員勧誘', en: 'Recruiting at the entrance ceremony' },
    detail: { ja: 'みやこめっせ', en: 'Miyako Messe' },
  },
  outing(16, '2026-05-01', '下鴨神社・宝ヶ池公園', 'Shimogamo Shrine and Takaragaike Park', '2026-05-01-shimogamo-takaragaike'),
  {
    date: '2026-05-30', kind: 'event',
    title: { ja: '第1回イベント撮影', en: 'Event photography #1' },
    detail: { ja: 'kuaspo2026', en: 'kuaspo2026' },
  },
  {
    date: '2026-06-14', kind: 'welcome',
    title: { ja: '第1回新入生歓迎会', en: 'Welcome party for new members #1' },
  },
  {
    date: '2026-06-21', kind: 'member-outing', outing: 1, trip: '2026-06-21-itami-senrigawa',
    title: { ja: '第1回個人企画撮影会', en: 'Member-planned outing #1' },
    detail: { ja: '伊丹空港（千里川土手）', en: 'Itami Airport (Senri River embankment)' },
  },
  outing(17, '2026-07-18', '琵琶湖博物館・水生植物園みずの森', 'Lake Biwa Museum and the Mizunomori aquatic garden', '2026-07-18-biwa-museum-mizunomori'),
  {
    date: '2026-08-08', kind: 'festival',
    title: { ja: '第9回龍頭祭', en: 'The 9th Ryūtō Festival' },
    detail: { ja: '写真部のたこ焼き屋さん、フォトブース（写真販売、チェキ）', en: 'A takoyaki stall and a photo booth (print sales and instant photos)' },
  },
  {
    date: '2026-08-13', end: '2026-08-14', kind: 'camp',
    title: { ja: '第1回写真部合宿', en: 'Club trip #1' },
    detail: { ja: 'ペルセウス座流星群、余呉湖、賤ヶ岳', en: 'The Perseid meteor shower, Lake Yogo and Mt. Shizugatake' },
  },
  {
    date: '2026-09-18', kind: 'recruiting',
    title: { ja: '大学秋学期入学生ウェルカムパーティーでの部員勧誘', en: 'Recruiting at the autumn-semester welcome party' },
  },
  outing(18, '2026-10-10', '奈良公園、若草山、鹿🦌！', 'Nara Park, Mt. Wakakusa and the deer', 'nara-park-wakakusa'),
  outing(19, '2026-10-18', '中之島バラ園、生駒山上遊園地', 'Nakanoshima rose garden and Ikoma Sanjo amusement park', '2026-10-18-nakanoshima-ikoma'),
  {
    date: '2026-10-24', end: '2026-10-25', kind: 'festival',
    title: { ja: '第58回龍尾祭', en: 'The 58th Ryūbi Festival' },
    detail: { ja: '写真部単体での展示、プリクラ、写真販売！', en: 'Our own exhibition, a photo-sticker booth and print sales' },
  },
  outing(20, '2026-11-14', '嵯峨野トロッコ、保津峡、紅葉🍁！', 'Sagano Romantic Train, Hozukyo gorge and autumn leaves', '2026-11-14-sagano-torokko-hozukyo'),
  outing(21, '2026-11-28', '箕面公園、紅葉🍁、梅田夜景！', 'Minoh Park, autumn leaves and Umeda at night', '2026-11-28-minoh-umeda'),
];
