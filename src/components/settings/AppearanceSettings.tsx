import {
  useSettingsStore,
  ACCENT_PRESETS,
  type Theme,
  type CoverStyle,
} from '@/store/settingsStore'
import { Icon } from '@/components/common/Icon'
import { SetRow, Seg, Slider } from '@/components/settings/controls'

export function AppearanceSettings() {
  const s = useSettingsStore()
  const set = s.set

  return (
    <section>
      <div className="section-head">
        <Icon name="palette" />
        <h2>Appearance</h2>
      </div>
      <p className="t-muted mb-4 text-[13px]">
        Make HearthShelf yours. Dark is home; light is a daytime option.
      </p>

      <div className="set-group">
        <SetRow
          title="Theme"
          desc="Dark is home; OLED goes pure black; light for daytime reading."
          control={
            <Seg<Theme>
              value={s.theme}
              onChange={(v) => set('theme', v)}
              options={[
                { value: 'dark', label: 'Dark' },
                { value: 'oled', label: 'OLED' },
                { value: 'light', label: 'Light' },
              ]}
            />
          }
        />

        <SetRow
          title="Accent colour"
          desc="The colour for buttons, progress, and active controls."
          control={
            <div className="swatch-row">
              {ACCENT_PRESETS.map((p) => (
                <button
                  type="button"
                  key={p.name}
                  title={p.name}
                  aria-label={p.name}
                  className={'swatch' + (s.accentHex === p.hex ? ' on' : '')}
                  style={{ background: p.hex }}
                  onClick={() => {
                    set('accentMode', 'manual')
                    set('accentHex', p.hex)
                  }}
                />
              ))}
            </div>
          }
        />

        <SetRow
          title="Cover-glow intensity"
          desc={
            s.theme === 'oled'
              ? 'OLED stays pure black, so it has no glow.'
              : 'How strongly colour glows at the top of each page.'
          }
          control={null}
          stacked
        >
          <Slider value={s.glow} min={0} max={60} onChange={(v) => set('glow', v)} />
        </SetRow>

        <SetRow
          title="Cover style"
          desc="Float artwork on the page, or sit it on cards."
          control={
            <Seg<CoverStyle>
              value={s.coverStyle}
              onChange={(v) => set('coverStyle', v)}
              options={[
                { value: 'floating', label: 'Floating' },
                { value: 'cards', label: 'Cards' },
              ]}
            />
          }
        />
      </div>
    </section>
  )
}
