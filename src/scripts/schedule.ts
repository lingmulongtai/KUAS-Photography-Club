import {scheduleText} from '../lib/schedule-display';
import type {LiveSchedule} from '../lib/google-schedule';
import {loadSchedule} from './live-schedule';
import {addToCalendarUrl} from '../lib/calendar-link';
import type {ScheduleEvent} from '../lib/schedule';

const element=<K extends keyof HTMLElementTagNameMap>(tag:K,cls='',text='')=>{
  const node=document.createElement(tag);node.className=cls;node.textContent=text;return node;
};
const dayString=(date:Date)=>new Date(+date+9*3600000).toISOString().slice(0,10);
const kinds={ja:{meeting:'ミーティング',trip:'撮影会',event:'イベント',deadline:'締切',other:'お知らせ'},en:{meeting:'Meeting',trip:'Photo outing',event:'Event',deadline:'Deadline',other:'Notice'}};
const dateStyles = {
  shortDay: { day: 'numeric', month: 'short', timeZone: 'UTC' },
  weekday: { weekday: 'short', timeZone: 'UTC' },
  event: { month: 'numeric', day: 'numeric', weekday: 'short', timeZone: 'UTC' },
  month: { month: 'long', year: 'numeric', timeZone: 'UTC' },
  checked: { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' },
} as const;
for(const root of document.querySelectorAll<HTMLElement>('[data-calendar-root]')) {
  let lang: 'ja' | 'en' = root.dataset.lang === 'en' ? 'en' : 'ja';
  let en = lang === 'en';
  const compact = root.dataset.compact === 'true';
  const formats = new Map<keyof typeof dateStyles, Intl.DateTimeFormat>();
  function formatDate(style: keyof typeof dateStyles, date: Date) {
    let format = formats.get(style);
    if (!format) {
      format = new Intl.DateTimeFormat(en ? 'en-GB' : 'ja-JP', dateStyles[style]);
      formats.set(style, format);
    }
    return format.format(date);
  }
  const content=root.querySelector<HTMLElement>('[data-calendar-content]')!,status=root.querySelector<HTMLElement>('[data-calendar-status]')!;
  let last = '';
  let markedFallbackDay = '';
  function markFallbackDates(today: string) {
    if (markedFallbackDay === today) return;
    for (const month of content.querySelectorAll<HTMLElement>('.month[data-month]')) {
      const current = month.dataset.month === today.slice(0, 7);
      month.classList.toggle('is-now', current);
      for (const el of month.querySelectorAll<HTMLElement>('[data-date]')) {
        const date = el.dataset.date!;
        el.classList.toggle('today', date === today);
        el.classList.toggle('past', date < today);
        const cell = el.closest('td');
        if (date === today) cell?.setAttribute('aria-current', 'date');
        else cell?.removeAttribute('aria-current');
      }
      if (current && !markedFallbackDay && !location.hash) month.scrollIntoView({ block: 'start' });
    }
    markedFallbackDay = today;
  }

  let pending: symbol | undefined;
  const fallback = compact ? Array.from(content.childNodes) : [];
  // the standing row for the usual weekly meeting stays first in the short list
  const regular=content.querySelector<HTMLElement>('[data-regular]');
  /** The short list on the home page: a large date, a coloured kind, and an add-to-calendar link. */
  function shortList(events:ScheduleEvent[]) {
    const list=element('ol','calendar-list');
    if(regular)list.append(regular.cloneNode(true));
    for(const event of events) {
      const li=element('li','calendar-event k-'+event.kind);li.dataset.date=event.date;
      const date=new Date(event.date+'T00:00:00Z');
      const when=element('span','ev-date');
      when.append(element('b','',en?formatDate('shortDay',date):(date.getUTCMonth()+1)+'/'+date.getUTCDate()),
        element('small','',formatDate('weekday',date)));
      const body=element('span','ev-body'),text=scheduleText(event.title,event.titleEn,lang);
      const title=element('b','',text);title.lang=en&&event.titleEn?'en':'ja';
      body.append(element('span','calendar-kind',kinds[lang][event.kind]),title);
      if(event.time||event.place)body.append(element('span','calendar-meta',[event.time,event.place].filter(Boolean).join(' · ')));
      const add=element('a','ev-add',en?'Add to calendar ':'カレンダーに追加 ');
      add.href=addToCalendarUrl({...event,title:text},'KUAS Photography Club');add.target='_blank';add.rel='noopener';
      const arrow=element('span','','↗');arrow.setAttribute('aria-hidden','true');add.append(arrow);
      li.append(when,body,add);list.append(li);
    }
    return list;
  }
  function eventList(events:ScheduleEvent[],today:string) {
    const list=element('ol','calendar-list');
    for(const event of events) {
      const li=element('li','calendar-event k-'+event.kind+(event.date<today?' past':''));li.dataset.date=event.date;
      const date=new Date(event.date+'T00:00:00Z');
      li.append(element('span','calendar-date',formatDate('event',date)),element('span','calendar-kind',kinds[lang][event.kind]));
      const title=element('b','',scheduleText(event.title,event.titleEn,lang));
      title.lang=en&&event.titleEn?'en':'ja';li.append(title);
      if(event.time||event.place)li.append(element('span','calendar-meta',[event.time,event.place].filter(Boolean).join(' · ')));
      list.append(li);
    }
    return list;
  }
  function render(data:LiveSchedule) {
    const today = dayString(new Date());
    let events = data.events;
    if (compact) {
      const limit = Math.trunc(Number(root.dataset.count) || 4);
      events = [];
      for (let i = 0; i < data.events.length && events.length !== limit; i++) {
        const event = data.events[i];
        if (event.date >= today) events.push(event);
      }
      if (limit < 0) events = events.slice(0, limit);
    }
    const key = (compact ? '' : today) + JSON.stringify(events);
    if (key === last) return;
    last = key;
    const fragment=document.createDocumentFragment();
    if(compact)fragment.append(shortList(events));
    else {
      const months=new Map<string,ScheduleEvent[]>([[today.slice(0,7),[]]]);
      for (const event of events) {
        const month = event.date.slice(0, 7);
        const items = months.get(month);
        if (items) items.push(event);
        else months.set(month, [event]);
      }
      for(const [month,items] of [...months].sort(([a],[b])=>a.localeCompare(b))) {
        const [year,m]=month.split('-').map(Number),section=element('section','calendar-month');
        section.id='calendar-'+month;section.dataset.month=month;
        const heading=element('h2','',en?formatDate('month',new Date(month+'-01T00:00:00Z')):year+'年 '+m+'月');
        heading.id=section.id+'-title';section.setAttribute('aria-labelledby',heading.id);
        const layout=element('div','calendar-layout'),table=element('table','calendar-grid');table.setAttribute('aria-label',heading.textContent!);
        const header=table.createTHead().insertRow();
        for(const name of en?['Mon','Tue','Wed','Thu','Fri','Sat','Sun']:['月','火','水','木','金','土','日']){const th=element('th','',name);th.scope='col';header.append(th);}
        const body=table.createTBody(),lead=(new Date(Date.UTC(year,m-1,1)).getUTCDay()+6)%7,days=new Date(Date.UTC(year,m,0)).getUTCDate();
        const dotsByDate = new Map<string, HTMLElement>();
        for (const event of items) {
          let dots = dotsByDate.get(event.date);
          if (!dots) {
            dots = element('span', 'calendar-dots');
            dotsByDate.set(event.date, dots);
          }
          const dot = element('i');
          dot.title = scheduleText(event.title, event.titleEn, lang);
          dot.lang = en && event.titleEn ? 'en' : 'ja';
          dots.append(dot);
        }
        let row=body.insertRow();
        for(let i=0;i<Math.ceil((lead+days)/7)*7;i++) {
          if(i&&i%7===0)row=body.insertRow();
          const cell=row.insertCell(),d=i-lead+1;if(d<1||d>days)continue;
          const date=month+'-'+String(d).padStart(2,'0');cell.textContent=String(d);
          cell.className=date===today?'today':i%7===5?'sat':i%7===6?'sun':'';
          if (date === today) cell.setAttribute('aria-current', 'date');
          const dots = dotsByDate.get(date);
          if (dots) cell.append(dots);
        }
        layout.append(table,items.length?eventList(items,today):element('p','muted',en?'No confirmed dates yet.':'確定した予定はまだありません。'));section.append(heading,layout);fragment.append(section);
      }
    }
    if(compact&&!events.length)fragment.append(element('p','muted small',en?'Other plans will be announced once confirmed.':'ほかの予定は、決まり次第お知らせします。'));
    content.replaceChildren(fragment);
  }
  async function refresh() {
    if (pending || document.hidden) return;
    if (!compact && !last) markFallbackDates(dayString(new Date()));
    status.hidden = false;
    const request = pending = Symbol();
    try {
      const data=await loadSchedule(lang);
      if (pending !== request) return;
      render(data);
      const time=formatDate('checked',new Date(data.updatedAt));
      status.textContent=en?'Google Calendar · checked '+time+' JST · '+(data.translationStatus==='partial'?'Some titles could not be translated; original text is shown.':'Event titles may be automatically translated.'):'Googleカレンダー連携 · '+time+' 更新';
    }catch{
      if (pending === request) status.textContent=en?'Calendar could not be refreshed. Check Google Calendar for the latest dates.':'カレンダーを更新できませんでした。最新の予定はGoogleカレンダーでご確認ください。';
    }finally{if (pending === request) pending = undefined;}
  }
  let started = false;
  let fallbackTimer: number | undefined;
  let observer: IntersectionObserver | undefined;
  const start = () => {
    if (started) return;
    started = true;
    if (fallbackTimer !== undefined) {
      clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
    }
    observer?.disconnect();
    observer = undefined;
    document.removeEventListener('hero:ready', start);
    document.removeEventListener('hero:error', start);
    document.removeEventListener('hero:intro-done', start);
    void refresh();
    window.setInterval(() => void refresh(), 60000);
  };
  if (compact) {
    document.addEventListener('home:before-language', () => {
      pending = undefined;
      last = '';
      content.replaceChildren(...fallback);
    });
    document.addEventListener('home:language', () => {
      lang = root.dataset.lang === 'en' ? 'en' : 'ja';
      en = lang === 'en';
      formats.clear();
      if (started) void refresh();
    });
  }
  const heroStage = document.querySelector('.hero-stage');
  const deferUntilHero = Boolean(heroStage)
    && !heroStage!.closest('.hero')?.classList.contains('is-ready')
    && !document.documentElement.classList.contains('screenshot-preview');
  if (deferUntilHero) {
    document.addEventListener('hero:ready', start, { once: true });
    document.addEventListener('hero:error', start, { once: true });
    document.addEventListener('hero:intro-done', start, { once: true });
    fallbackTimer = window.setTimeout(start, 4000);
    if (typeof IntersectionObserver === 'function') {
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) start();
        },
        { rootMargin: '300px 0px' },
      );
      observer.observe(root);
    }
  } else {
    start();
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && started) void refresh(); });
}
