import { SettingsTipIcon } from '../../components/SettingsTipPopup';
import type { CutterDetails } from './model';
import outline from './outline.webp';
import stamp from './stamp.webp';
import combined from './combined.webp';

const styles = {
  outline: {
    label: 'Simple cutter', subtitle: 'Cut the outline', image: outline,
    title: 'Leave room for icing',
    description: 'The open cutter cuts the outside shape. Switch back to Stamp any time to use your saved detail lines.',
    alt: 'Open heart-shaped cutter with a wide grip',
  },
  stamp: {
    label: 'Stamp', subtitle: 'Press in the details', image: stamp,
    title: 'Press the design into dough',
    description: 'Trace or draw the lines you want to press. Export the stamp, then choose Simple cutter to export its matching outline separately.',
    alt: 'Heart stamp with a raised smile on a flat backing',
  },
  combined: {
    label: 'Built-in stamp', subtitle: 'Cut and press together', image: combined,
    title: 'Cut and stamp in one press',
    description: 'The outer edge cuts through the dough. The raised lines stop short of that edge. Use dough thicker than the setback and thinner than the cutter height minus 2 mm.',
    alt: 'Heart cutter with a raised smile inside the cutting wall',
  },
};

type Part = CutterDetails['mode'];
function StyleTip({ part }: { part: Part }) {
  const { label, title, description, image, alt } = styles[part];
  return <SettingsTipIcon tipKey={part} customTopic={{ label, cards: [
    { title, description, mediaUrl: image, mediaAlt: alt, mediaType: 'image' },
  ] }} />;
}

export function CutterStylePicker({ part, disabled, onSelect }: {
  part: Part; disabled: boolean; onSelect: (next: Part) => void;
}) {
  return <section className="cutter-style" aria-label="Print part">
    <h3>What would you like to make?</h3>
    {(['outline', 'stamp'] as const).map(key => {
      const active = key === 'outline' ? part === key : part !== 'outline';
      const style = styles[key];
      return <div key={key} className="cutter-choice">
        <button type="button" aria-label={style.label} aria-pressed={active} disabled={disabled}
          onClick={() => onSelect(active ? part : key)}>
          <img alt="" src={style.image} />
          <span><strong>{style.label}</strong><small>{style.subtitle}</small></span>
          {active && <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16"><path d="M3 8l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>}
        </button>
        <StyleTip part={key} />
      </div>;
    })}
    {part !== 'outline' && <div className="cutter-combine">
      <label className="cutter-check"><input type="checkbox" checked={part === 'combined'} disabled={disabled}
        onChange={event => onSelect(event.target.checked ? 'combined' : 'stamp')} />Build stamp into cutter</label>
      <StyleTip part="combined" />
    </div>}
  </section>;
}
