import { Component, input } from "@angular/core";
/** Aura is the shared capability mark for every AI surface. Adjacent text names the action. */
@Component({
  selector: "app-ai-mark",
  host: { "aria-hidden": "true" },
  template: `<span
    class="aura-mark"
    [class.is-thinking]="thinking()"
    [style.--aura-size.px]="size()"
  ></span>`,
  styles: `
    :host {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      vertical-align: middle;
      line-height: 0;
    }
  `,
})
export class AiMark {
  readonly size = input(20);
  readonly thinking = input(false);
}
