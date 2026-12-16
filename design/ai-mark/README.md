# Aura — AEGIS AI identity

Aura is the approved mark for AI capabilities across the current workspace and the legacy application. Rejected explorations have been removed.

The runtime source of truth is [`public/assets/brand/aura.svg`](../../public/assets/brand/aura.svg); its shared stylesheet is [`aura.css`](../../public/assets/brand/aura.css). Angular synchronizes the same SVG and CSS into its generated public assets before start, build and test (`npm run sync:brand`). The development launcher runs that synchronization too. The existing AEGIS product identity and normal status/navigation icons retain their meaning.

## Usage

- Angular: import `AiMark`, then use `<app-ai-mark [size]="20" />`. Use `[thinking]="true"` only while AI work is in progress.
- Legacy HTML: `<span class="aura-mark" aria-hidden="true"></span>` with `/assets/brand/aura.css` loaded.
- Use currentColor and theme tokens; 16–24px suits controls, 24–36px suits assistant headers or welcome states.
- Keep accessible action labels. The mark is decorative when adjacent text already names the control.
- Use Aura for assistant entry points, assistant-authored messages, AI suggestions, generation actions and assistant-origin provenance. Preserve checkmarks and other icons that communicate workflow status.
- The thinking treatment changes opacity gently, honors reduced motion, and never rotates the identity mark.

The approved design sheet is in [`aura/index.html`](aura/index.html).
