import { AiMark } from "./ai-mark";
import { RouterLink } from "@angular/router";
import {
  Component,
  DestroyRef,
  ElementRef,
  ViewChild,
  afterNextRender,
  effect,
  inject,
  input,
  output,
  Injector,
} from "@angular/core";
import { FormsModule } from "@angular/forms";
import { WorkspaceAssistantState } from "./workspace-assistant-state";
@Component({
  selector: "app-design-chat",
  imports: [AiMark, FormsModule, RouterLink],
  templateUrl: "./design-chat.html",
  styleUrl: "./design-chat.css",
})
export class DesignChat {
  citationParts(text:string) {
    return text.split(/(\[knowledge:[0-9a-f-]{36}:v\d+\])/i).filter(Boolean).map(value=>{
      const match=/^\[knowledge:([0-9a-f-]{36}):v(\d+)\]$/i.exec(value);
      return {text:value,document:match?.[1],version:match?.[2]};
    });
  }
  readonly assistant = inject(WorkspaceAssistantState);
  readonly close = output<void>();
  readonly openProposals = output<string>();
  readonly conversationChanged = output<void>();
  readonly visible = input(true);
  @ViewChild("messageList") messages?: ElementRef<HTMLElement>;
  @ViewChild("composerInput") composerInput?: ElementRef<HTMLTextAreaElement>;
  private readonly injector = inject(Injector);
  private readonly destroy = inject(DestroyRef);
  constructor() {
    effect(() => {
      this.assistant.active();
      this.visible();
      afterNextRender(
        () => {
          if (
            !this.destroy.destroyed &&
            this.visible() &&
            this.assistant.followMessages()
          )
            this.scrollToLatest();
        },
        { injector: this.injector },
      );
    });
  }
  focusComposer() {
    this.composerInput?.nativeElement.focus();
  }
  scrollToLatest() {
    const list = this.messages?.nativeElement;
    if (list) list.scrollTop = list.scrollHeight;
    this.assistant.newResponse.set(false);
    this.assistant.followMessages.set(true);
  }
  onScroll() {
    const list = this.messages?.nativeElement;
    if (list)
      this.assistant.followMessages.set(
        list.scrollHeight - list.scrollTop - list.clientHeight < 64,
      );
  }
  async chooseConversation(id: string) {
    await this.assistant.open(id);
    this.conversationChanged.emit();
  }
  async startConversation(example = false) {
    await this.assistant.newConversation(example);
    this.conversationChanged.emit();
    this.focusComposer();
  }
  async reload() {
    if (
      this.assistant.hasUnsavedWork() &&
      !window.confirm(
        "Reload this conversation? Unsaved proposal edits and message text will be discarded.",
      )
    )
      return;
    await this.assistant.load(this.assistant.active()?.id);
  }
  proposalsFor(message: string) {
    return (
      this.assistant
        .active()
        ?.proposals.filter((x) => x.messageId === message) || []
    );
  }
}
