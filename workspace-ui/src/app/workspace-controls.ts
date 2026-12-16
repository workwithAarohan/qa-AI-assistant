import {Component,inject} from '@angular/core';
import {ThemeService} from './theme.service';
@Component({selector:'app-workspace-appearance',template:`<label for="appearance-mode">Appearance</label><select id="appearance-mode" [value]="themes.mode()" (change)="themes.set($any($event.target).value)"><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select>`,styles:':host{display:flex;gap:10px;align-items:center}label{font-size:12px;color:var(--muted)}select{padding:8px;border:1px solid var(--border);border-radius:7px;background:var(--surface);color:var(--text);font-size:12px;min-width:0;width:100%}'})
export class WorkspaceAppearance{readonly themes=inject(ThemeService);}
export function rememberReturn(){try{sessionStorage.setItem('aegis.returnTo',location.pathname+location.search);}catch{}}
