export const APP_NAME = 'Tackjoint';

export const LINKS = {
  feedback: 'https://github.com/williavs/tackjoint/issues/new?labels=feedback&title=Feedback%3A%20',
  coffee: 'https://buy.stripe.com/6oU7sLeg4g8W830aab04801',
  linkedin: 'https://www.linkedin.com/in/willyv3',
  me: 'https://github.com/WillyV3',
  shellsmith: 'https://williavs.github.io/shellsmith/',
  ohmigami: 'https://williavs.github.io/ohmigami/',
};

const ICONS = {
  feedback: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H9l-5 4z"/></svg>',
  coffee: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9h11v5a4 4 0 0 1-4 4H9a4 4 0 0 1-4-4zM16 10.5h1.5a2 2 0 0 1 0 4H16M9 3.5v2.5M12 3.5v2.5"/></svg>',
  linkedin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16v16H4zM8 11v5M8 8v.01M12 16v-5M12 13a2 2 0 0 1 4 0v3"/></svg>',
};

/** The owner's links (feedback, coffee, LinkedIn, sister apps, badge), shared by the home screen and Help. */
export function ownerLinks(): HTMLElement {
  const row = document.createElement('nav');
  row.className = 'owner-links';
  row.setAttribute('aria-label', 'About');
  const add = (href: string, title: string, html: string) => {
    const a = document.createElement('a');
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener';
    a.title = title;
    a.innerHTML = html;
    row.append(a);
  };
  add(LINKS.feedback, 'Something broken, or something you want? Open an issue on GitHub', `${ICONS.feedback}<span>Feedback</span>`);
  add(LINKS.coffee, 'Buy Willy a coffee: pay what you like, through Stripe', `${ICONS.coffee}<span>Coffee</span>`);
  add(LINKS.linkedin, 'Willy on LinkedIn', `${ICONS.linkedin}<span>LinkedIn</span>`);
  add(LINKS.shellsmith, 'shellsmith: printable cases for what you build', '<span>shellsmith</span>');
  add(LINKS.ohmigami, 'Ohmigami: circuit sculptures from brass wire', '<span>Ohmigami</span>');
  add(LINKS.me, 'Made by Willy: WillyV3 on GitHub', `<img src="${import.meta.env.BASE_URL}willy.png" alt="Willy, in 8-bit"><span>Willy</span>`);
  return row;
}
