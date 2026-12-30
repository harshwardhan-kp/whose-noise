import { Label } from '../components/Label';
import type { RoutePath } from '../lib/router';

interface PlaceholderPageProps {
  title: string;
  emphasis: string;
  note: string;
  onNavigate: (to: RoutePath) => void;
}

export function PlaceholderPage({
  title,
  emphasis,
  note,
  onNavigate,
}: PlaceholderPageProps) {
  return (
    <div className="page-enter placeholder-page">
      <Label>coming next</Label>
      <h1 className="sentence-headline">
        {title} <em className="sentence-em">{emphasis}</em>.
      </h1>
      <p className="sentence-sub">{note}</p>
      <div>
        <button
          type="button"
          className="action-btn"
          onClick={() => onNavigate('/demo')}
        >
          open demo
        </button>
      </div>
    </div>
  );
}
