import { Component, Input, OnChanges, signal, HostListener, ElementRef } from "@angular/core";
import { HttpClient } from "@angular/common/http";
import { firstValueFrom } from "rxjs";
import { Session } from "./catalog-api";
import { ActivatedRoute } from "@angular/router";

interface KnowledgeDocument {
  id: string; title: string; documentType: string; state: string;
  ownerId: string; currentVersion: number; updatedAt: string;
}

@Component({
  selector: "app-knowledge",
  standalone: true,
  templateUrl: "./knowledge.html",
  styleUrls: ["./knowledge.css"],
})
export class Knowledge implements OnChanges {
  private loadSequence=0;
  ngOnChanges(){this.selected.set(null);this.creating.set(false);this.editing.set(false);this.versions.set([]);this.documents.set([]);this.capabilities.set({canAuthor:false,canReview:false});void this.ngOnInit();}
  @Input({ required: true }) organization = "";
  @Input({ required: true }) project = "";
  @Input({ required: true }) application = "";
  @Input({ required: true }) session!: Session;
  readonly capabilities = signal({canAuthor:false,canReview:false});
  private headers() { return {headers:{[this.session.csrfHeaderName]:this.session.csrfToken}}; }
  readonly documents = signal<KnowledgeDocument[]>([]);
  readonly busy = signal(true);
  readonly error = signal("");
  readonly filter = signal("ALL");
  readonly selected = signal<KnowledgeDocument | null>(null);
  readonly versions = signal<{id:string;version:number;contentHash:string;content:string;sourceReference:string|null;approvedAt:string|null}[]>([]);
  readonly creating = signal(false);
  readonly editing = signal(false);
  startRevision() { const current=this.versions()[0]; if(!current)return; this.draftContent.set(current.content);this.draftSource.set(current.sourceReference||"");this.editing.set(true); }
  async saveRevision() {
    const document=this.selected();if(!document || this.saving())return;
    this.saving.set(true);this.error.set("");
    try{
      await firstValueFrom(this.http.post(`/api/organizations/${this.organization}/projects/${this.project}/applications/${this.application}/knowledge/${document.id}/versions`,{version:document.currentVersion,content:this.draftContent(),sourceReference:this.draftSource()||null},this.headers()));
      this.editing.set(false);this.selected.set(null);await this.ngOnInit();
    }catch{this.error.set("Revision could not be saved. Reload the document before retrying.");}finally{this.saving.set(false);}
  }
  readonly saving = signal(false);
  readonly draftTitle = signal("");
  readonly draftType = signal("REQUIREMENT");
  readonly draftContent = signal("");
  readonly draftSource = signal("");
  constructor(private readonly http: HttpClient, private readonly element: ElementRef<HTMLElement>, private readonly route:ActivatedRoute) {}
  @HostListener('keydown',['$event']) modalKey(event:KeyboardEvent) {
    if(!this.creating() && !this.selected())return;
    if(event.key==='Escape'){event.preventDefault();this.closeCreate();this.closeDetail();return;}
    if(event.key==='Tab'){
      const nodes=Array.from(this.element.nativeElement.querySelectorAll<HTMLElement>('.detail-panel button:not([disabled]),.detail-panel input,.detail-panel textarea,.detail-panel select'));
      const first=nodes[0],last=nodes[nodes.length-1];
      if(event.shiftKey && event.target===first){event.preventDefault();last?.focus();}
      else if(!event.shiftKey && event.target===last){event.preventDefault();first?.focus();}
    }
  }
  private focusModal(){setTimeout(()=>this.element.nativeElement.querySelector<HTMLElement>('.detail-panel button')?.focus());}
  items() {
    const value = this.filter();
    return value === "ALL" ? this.documents() : this.documents().filter((x) => x.state === value);
  }
  count(state: string) { return this.documents().filter((x) => x.state === state).length; }
  private sampleDocuments(): KnowledgeDocument[] { return [
    { id: "sample-checkout-requirements", title: "Checkout Simulator requirements", documentType: "REQUIREMENT", state: "APPROVED", ownerId: "sample", currentVersion: 1, updatedAt: "Sample content" },
    { id: "sample-payment-guide", title: "Payment outcomes and recovery guide", documentType: "GUIDE", state: "APPROVED", ownerId: "sample", currentVersion: 1, updatedAt: "Sample content" },
    { id: "sample-test-data", title: "Checkout test data and constraints", documentType: "RUNBOOK", state: "DRAFT", ownerId: "sample", currentVersion: 1, updatedAt: "Sample content" },
  ]; }
  async select(document: KnowledgeDocument) {
    this.selected.set(document); this.versions.set([]); this.error.set("");this.focusModal();
    try {
      const base=`/api/organizations/${this.organization}/projects/${this.project}/applications/${this.application}/knowledge/${document.id}/versions`;
      const versions=await firstValueFrom(this.http.get<ReturnType<typeof this.versions>>(base));
      const requested=Number(this.route.snapshot.queryParamMap.get('version'));
      if(this.selected()?.id===document.id) this.versions.set(requested ? [...versions].sort((a,b)=>Number(b.version===requested)-Number(a.version===requested)) : versions);
    } catch { if(this.selected()?.id===document.id) this.error.set("Document content could not be loaded. Please retry."); }
  }
  closeDetail() { if(this.saving())return;this.selected.set(null);this.editing.set(false); }
  openCreate() { this.creating.set(true);this.focusModal(); }
  closeCreate() { if (!this.saving()) this.creating.set(false); }
  async saveCreate() {
    if (!this.draftTitle().trim() || !this.draftContent().trim()) return;
    this.saving.set(true); this.error.set("");
    try {
      const base = `/api/organizations/${this.organization}/projects/${this.project}/applications/${this.application}/knowledge`;
      await firstValueFrom(this.http.post(base, { title:this.draftTitle(), documentType:this.draftType(), content:this.draftContent(), sourceReference:this.draftSource() || null }, this.headers()));
      this.creating.set(false); this.draftTitle.set(""); this.draftContent.set(""); this.draftSource.set(""); await this.ngOnInit();
    } catch { this.error.set("The document could not be created. Check your author permission and try again."); }
    finally { this.saving.set(false); }
  }
  async transition(document: KnowledgeDocument, action: "submit" | "approve" | "archive" | "reject") {
    if(this.saving()) return;
    this.saving.set(true);
    this.error.set("");
    try {
      const base = `/api/organizations/${this.organization}/projects/${this.project}/applications/${this.application}/knowledge/${document.id}/${action}`;
      await firstValueFrom(this.http.post(base, {}, this.headers()));
      this.selected.set(null); await this.ngOnInit();
    } catch { this.error.set(`This document could not be ${action === "submit" ? "submitted" : action === "archive" ? "archived" : "approved"}. Check your permission or refresh the document.`); }
    finally { this.saving.set(false); }
  }
  async ngOnInit() {
    const sequence=++this.loadSequence;
    this.busy.set(true);
    try {
      const base = `/api/organizations/${this.organization}/projects/${this.project}/applications/${this.application}/knowledge`;
      const [documents, capabilities] = await Promise.all([
        firstValueFrom(this.http.get<KnowledgeDocument[]>(base)),
        firstValueFrom(this.http.get<{canAuthor:boolean;canReview:boolean}>(base.replace(/knowledge$/, 'library/capabilities'))),
      ]);
      if(sequence!==this.loadSequence)return;
      this.capabilities.set(capabilities);
      this.documents.set(documents);
      const document=this.route.snapshot.queryParamMap.get('document');
      const target=documents.find(item=>item.id===document);
      if(target)await this.select(target);
    } catch { if(sequence===this.loadSequence){this.documents.set([]); this.error.set("Knowledge service is unavailable. Please retry after the connection is restored.");} }
    finally { if(sequence===this.loadSequence)this.busy.set(false); }
  }
}
