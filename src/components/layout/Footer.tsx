import { Link } from 'react-router-dom';

const FAMILY_LINKS = [
  { name: 'exit1', href: 'https://exit1.dev/?ref=exit1-footer' },
  { name: 'Day3', href: 'https://day3.app/?ref=exit1-footer' },
  { name: 'nvoke', href: 'https://nvoke.run/?ref=exit1-footer' },
];

const Footer = () => (
  <footer className="border-t border-border/40 py-4 px-6 flex-shrink-0">
    <div className="flex flex-col sm:flex-row items-center justify-between gap-2 max-w-7xl mx-auto">
      <div className="text-foreground font-mono tracking-widest text-sm opacity-80">
        &copy; {new Date().getFullYear()} EXIT1.DEV
      </div>
      <nav className="flex items-center gap-4 text-xs text-muted-foreground">
        <Link to="/release-notes" className="hover:text-foreground transition-colors">
          Release Notes
        </Link>
        <span className="opacity-30">|</span>
        <Link to="/privacy" className="hover:text-foreground transition-colors">
          Privacy Policy
        </Link>
        <span className="opacity-30">|</span>
        <Link to="/terms" className="hover:text-foreground transition-colors">
          Terms of Service
        </Link>
      </nav>
    </div>
    <p className="max-w-7xl mx-auto mt-2 text-center sm:text-left text-[11px] text-muted-foreground/60">
      Made by Pradsgaard Labs:{' '}
      {FAMILY_LINKS.map((item, i) => (
        <span key={item.name}>
          {i > 0 && ', '}
          <a
            href={item.href}
            target="_blank"
            rel="noopener"
            className="hover:text-foreground transition-colors"
          >
            {item.name}
          </a>
        </span>
      ))}
    </p>
  </footer>
);

export default Footer;
