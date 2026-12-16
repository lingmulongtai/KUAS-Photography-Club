/**
 * Facts about the club, in one place.
 * Edit this file when the meeting room, member count or contacts change.
 */
export const club = {
  name: 'KUAS Photography Club',
  nameJa: '京都先端科学大学写真部',
  shortJa: 'KUAS 写真部',
  university: '京都先端科学大学',
  campus: '太秦キャンパス',
  members: 74,
  membersAsOf: '2026年10月',
  meetings: {
    day: '毎週金曜',
    dayEn: 'Fridays',
    times: ['18:00〜'],
    room: 'S306',
  },
  feePerSemester: 1000,
  /**
   * Places the club has actually been to photograph, for the home page introduction
   * ("これまでに…へ撮りに行きました"). The sentence stays hidden while this is empty.
   * Example: { ja: '伏見稲荷大社', en: 'Fushimi Inari Taisha' }
   */
  visitedPlaces: [] as { ja: string; en: string }[],
  instagram: {
    handle: 'kuas_photographyclub',
    url: 'https://www.instagram.com/kuas_photographyclub',
  },
  /** Public contact address. */
  email: 'kuas.photography.club@gmail.com',
  github: 'https://github.com/lingmulongtai/KUAS-Photography-Club',
} as const;

/**
 * Forms the club runs itself. Paste a form's share link here; while it is empty the site points
 * people to Instagram and email instead. Outside parties contact the club by Instagram DM or email only.
 */
export const forms = {
  /** Microsoft Forms. Sign-in required; questions, language and permitted account scope unverified. */
  join: 'https://forms.cloud.microsoft/r/ZGB8GdNTUC',
};

export const nav = [
  { href: '/gallery/', ja: 'ギャラリー', en: 'Gallery', icon: 'gallery' },
  { href: '/activities/', ja: '活動の記録', en: 'Activities', icon: 'activities' },
  { href: '/schedule/', ja: 'スケジュール', en: 'Schedule', icon: 'schedule' },
  { href: '/learn/', ja: '写真を学ぶ', en: 'Learn', icon: 'learn' },
  { href: '/about/', ja: '写真部について', en: 'About', icon: 'about' },
  { href: '/guidelines/', ja: 'ガイドライン', en: 'Guidelines', icon: 'guidelines' },
] as const;
