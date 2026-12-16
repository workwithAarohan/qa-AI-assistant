import { AiMark } from "./ai-mark";
import { Component, inject, output } from "@angular/core";
import { FormsModule } from "@angular/forms";
import { RouterLink } from "@angular/router";
import { WorkspaceAssistantState } from "./workspace-assistant-state";
@Component({
  selector: "app-assistant-proposals",
  imports: [AiMark, FormsModule, RouterLink],
  templateUrl: "./assistant-proposals.html",
  styleUrl: "./assistant-proposals.css",
})
export class AssistantProposals {
  readonly assistant = inject(WorkspaceAssistantState);
  readonly showChat = output<void>();
}
