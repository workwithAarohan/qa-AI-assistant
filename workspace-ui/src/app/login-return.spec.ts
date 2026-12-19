import { rememberReturn, takeReturnTarget } from './login-return';

describe('Login return navigation', () => {
  afterEach(() => {
    sessionStorage.removeItem('aegis.returnTo');
    history.replaceState(null, '', '/');
  });
  it('restores an application section, query and fragment exactly once', () => {
    const target = '/workspace/org/project/application/tests?view=drafts&draft=test-id#definition';
    history.replaceState(null, '', target);
    rememberReturn();
    expect(takeReturnTarget()).toBe(target);
    expect(takeReturnTarget()).toBeNull();
  });
  it('restores a console destination', () => {
    sessionStorage.setItem('aegis.returnTo', '/console/organizations/org?section=people');
    expect(takeReturnTarget()).toBe('/console/organizations/org?section=people');
  });
  it('discards external URLs and unrelated destinations', () => {
    for (const target of ['https://example.test', '//example.test', '/\\example.test', '/console-other', '/login', '/console/../../login']) {
      sessionStorage.setItem('aegis.returnTo', target);
      expect(takeReturnTarget()).toBeNull();
      expect(sessionStorage.getItem('aegis.returnTo')).toBeNull();
    }
  });
});
