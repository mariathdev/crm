const paths = {
 mail:'M3 5h18v14H3z M3 5l9 7 9-7',
 calendar:'M4 5h16v16H4z M4 10h16 M8 3v4 M16 3v4 M8 14h2 M14 14h2 M8 18h2',
 logout:'M9 4H4v16h5 M9 12h12 m-4-4 4 4-4 4',
 arrowUp:'M6 18 18 6 M6 6h12v12',
 inbox:'M4 4h16v15H4z M4 12h4l2 3h4l2-3h4',
 columns:'M4 4h16v16H4z M9 4v16 M15 4v16',
 tag:'m3 3 8 .1 10 10-8 8L3 11V3Z M7.5 7.5h.01',
 workflow:'M4 3h6v6H4z M14 15h6v6h-6z M17 3v7H7v5 M4 15h6v6H4z M17 10v5',
 sparkles:'m12 3 2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4L12 3Z M20 3v4 M18 5h4',
 send:'m21 3-7 18-4-7-7-4L21 3Z M10 14 21 3',
 plug:'m7 3 3 3 M17 3l-3 3 M6 8l10 10 M5 9l5-5 10 10-5 5H9l-4-4V9Z M6 18l-3 3',
 bookmark:'M6 3h12v18l-6-4-6 4V3Z',
 help:'M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2-3 4 M12 17h.01 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
 shield:'m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Z m-3 9 2 2 4-4',
 chevrons:'m9 8 3-3 3 3 m-6 8 3 3 3-3',
 chevronDown:'m6 9 6 6 6-6',
 layout:'M3 4h18v16H3z M8 4v16 M8 9h13',
 menu:'M4 6h16 M4 12h16 M4 18h16',
 panelLeft:'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z M9 4v16',
 x:'M6 6l12 12 M18 6 6 18',
 search:'M20 20l-5-5 M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
 messages:'M21 11a7 7 0 0 1-7 7H9l-5 3 1-5a7 7 0 0 1-2-5 7 7 0 0 1 7-7h4a7 7 0 0 1 7 7 M8 10h8 M8 13h5',
 whatsapp:'M21 11.5A9 9 0 0 1 7 19l-5 1 1.5-5A9 9 0 1 1 21 11.5 M8 7c-2 3 3 8 6 8l2-2-3-1-1 1-2-2 1-1-1-3H8Z',
 users:'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M17 4a4 4 0 0 1 0 7 M22 21v-2a4 4 0 0 0-3-3.87',
 trend:'m3 17 6-6 4 4 8-10 M15 5h6v6',
 check:'m5 12 4 4 10-10',
 x:'m6 6 12 12 M6 18 18 6',
 arrow:'M5 12h14 m-5-5 5 5-5 5',
 bolt:'m13 2-9 12h7l-1 8 10-13h-7l1-7Z'
};
export function icon(name) {
 const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
 svg.setAttribute('viewBox','0 0 24 24'); svg.setAttribute('class','icon');svg.setAttribute('aria-hidden','true');
 const path=document.createElementNS(svg.namespaceURI,'path'); path.setAttribute('d',paths[name]||paths.messages);svg.append(path);return svg;
}
export function hydrateIcons(root=document){ root.querySelectorAll('[data-icon]').forEach(el=>{ if(!el.querySelector('svg'))el.append(icon(el.dataset.icon)); }); }
