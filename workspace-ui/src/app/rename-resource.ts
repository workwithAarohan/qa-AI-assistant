import { Component, inject, input, output, signal, OnInit, DestroyRef } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NamedResource, Session } from './catalog-api';

@Component({
  selector: 'app-rename-resource',
  template: `
    @if (allowed()) {
      <form (submit)="save($event, name.value)">
        <label [for]="'rename-'+resource().id">{{kind()}} name</label>
        <input [id]="'rename-'+resource().id" #name [value]="resource().name" required maxlength="120" [disabled]="busy() || conflicted()">
        <button type="submit" [disabled]="busy() || conflicted() || resource().revision === undefined">Save name</button>
      </form>
    }
    @if (message()) { <p role="status">{{message()}}</p> }
    @if (error()) { <p role="alert">{{error()}}</p> }
    @if (conflicted()) { <button type="button" (click)="reload.emit()">Reload workspace</button> }
  `,
  styles: `:host{display:block;margin:20px 0}input,button{padding:10px;margin:8px;border:1px solid var(--border);border-radius:6px}p{font-size:13px}`,
})
export class RenameResource implements OnInit {
  readonly resource = input.required<NamedResource>();
  readonly endpoint = input.required<string>();
  readonly kind = input.required<string>();
  readonly session = input.required<Session>();
  readonly renamed = output<NamedResource>();
  readonly reload = output<void>();
  readonly allowed=signal(false);
  readonly busy=signal(false);
  readonly conflicted=signal(false);
  readonly error=signal('');
  readonly message=signal('');
  private readonly http=inject(HttpClient);
  private readonly destroy=inject(DestroyRef);
  private read<T>(request: import('rxjs').Observable<T>) {
    return firstValueFrom(request.pipe(takeUntilDestroyed(this.destroy)));
  }
  async ngOnInit() {
    try {
      const result=await this.read(this.http.get<{canAdminister:boolean}>(`${this.endpoint()}/administration`));
      this.allowed.set(result.canAdminister);
    } catch { if(!this.destroy.destroyed) this.error.set('Rename permissions could not be loaded.'); }
  }
  async save(event: Event, name: string) {
    event.preventDefault();
    const revision=this.resource().revision;
    if(this.busy() || this.conflicted() || !this.allowed() || revision===undefined || !name.trim()) return;
    this.busy.set(true);this.error.set('');this.message.set('');
    try {
      const session=this.session();
      const result=await this.read(this.http.patch<NamedResource>(this.endpoint(),{name:name.trim(),revision},
        {headers:{[session.csrfHeaderName]:session.csrfToken}}));
      if(this.destroy.destroyed) return;
      this.renamed.emit(result);this.message.set('Name saved and recorded in audit history.');
    } catch(error) {
      if(this.destroy.destroyed) return;
      if(error instanceof HttpErrorResponse && error.status===409) {
        this.conflicted.set(true);this.error.set('This name changed since you loaded it. Reload before editing again.');
      } else if(error instanceof HttpErrorResponse && [401,403,404].includes(error.status)) {
        this.allowed.set(false);this.error.set('Your access changed. Reload the workspace.');
      } else this.error.set('Name could not be saved.');
    } finally { this.busy.set(false); }
  }
}
