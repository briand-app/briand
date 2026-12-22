import { Monitor, Moon, Sun } from 'lucide-react';
import { setTheme, useTheme, type ThemeChoice } from '../theme';

/** One click between light and dark, wherever there is room for an icon. */
export function ThemeToggle() {
  const { theme } = useTheme();
  const next = theme === 'dark' ? 'light' : 'dark';
  return (
    <button
      type="button"
      className="icon-button theme-toggle"
      aria-label={`Switch to ${next} mode`}
      title={`Switch to ${next} mode`}
      onClick={() => setTheme(next)}
    >
      <Sun className="sun" size={17} aria-hidden="true" />
      <Moon className="moon" size={17} aria-hidden="true" />
    </button>
  );
}

const choices: Array<[ThemeChoice, string, typeof Sun]> = [
  ['system', 'Match device', Monitor],
  ['light', 'Light', Sun],
  ['dark', 'Dark', Moon],
];

/** The full choice for Settings, including going back to the device's own setting. */
export function ThemeChoiceControl() {
  const { choice } = useTheme();
  return (
    <div className="segmented" role="radiogroup" aria-label="Appearance">
      {choices.map(([value, label, Icon]) => (
        <button key={value} type="button" role="radio" aria-checked={choice === value} onClick={() => setTheme(value)}>
          <Icon size={15} aria-hidden="true" /> {label}
        </button>
      ))}
    </div>
  );
}
