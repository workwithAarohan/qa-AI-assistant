import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { App } from './app';
import { PENDING_INVITATION } from './invitation-token';

describe('Sign-in return entry point', () => {
  const navigateByUrl = vi.fn();
  beforeEach(() => {
    sessionStorage.clear();
    navigateByUrl.mockReset();
    history.replaceState(null, '', '/');
    TestBed.configureTestingModule({ imports: [App], providers: [{ provide: Router, useValue: { navigateByUrl } }] });
  });
  afterEach(() => { sessionStorage.clear(); history.replaceState(null, '', '/'); });
  it('restores the saved test view at the login callback landing page', () => {
    sessionStorage.setItem('aegis.returnTo', '/workspace/org/project/app/tests?draft=id#definition');
    TestBed.runInInjectionContext(() => new App()).ngOnInit();
    expect(navigateByUrl).toHaveBeenCalledWith('/workspace/org/project/app/tests?draft=id#definition', { replaceUrl: true });
  });
  it('returns an invitation without retaining a stale workspace destination', () => {
    sessionStorage.setItem(PENDING_INVITATION, 'a'.repeat(43));
    sessionStorage.setItem('aegis.returnTo', '/console');
    TestBed.runInInjectionContext(() => new App()).ngOnInit();
    expect(navigateByUrl).toHaveBeenCalledWith('/accept-invitation', { replaceUrl: true });
    expect(sessionStorage.getItem('aegis.returnTo')).toBeNull();
  });
  it('does not let an old invitation replace a directly opened workspace', () => {
    history.replaceState(null, '', '/workspace/org/project/app/runs');
    sessionStorage.setItem(PENDING_INVITATION, 'a'.repeat(43));
    TestBed.runInInjectionContext(() => new App()).ngOnInit();
    expect(navigateByUrl).not.toHaveBeenCalled();
  });
});
