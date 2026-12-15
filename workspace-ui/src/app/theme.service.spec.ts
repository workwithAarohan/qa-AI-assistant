import { TestBed } from '@angular/core/testing';
import { ThemeService } from './theme.service';
describe('Workspace appearance', () => {
  afterEach(() => {
    localStorage.removeItem('aegis.theme');
    delete document.documentElement.dataset['theme'];
  });
  it('applies and persists a chosen theme', () => {
    const service = TestBed.inject(ThemeService);
    service.set('dark');
    expect(document.documentElement.dataset['theme']).toBe('dark');
    expect(localStorage.getItem('aegis.theme')).toBe('dark');
    service.set('light');
    expect(document.documentElement.dataset['theme']).toBe('light');
  });
  it('restores the saved preference and rejects invalid modes', () => {
    localStorage.setItem('aegis.theme', 'dark');
    const service = TestBed.inject(ThemeService);
    expect(service.mode()).toBe('dark');
    service.set('unexpected');
    expect(service.mode()).toBe('dark');
  });
  it('still switches when browser storage is unavailable', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('Storage blocked');
    });
    const service = TestBed.inject(ThemeService);
    service.set('dark');
    expect(document.documentElement.dataset['theme']).toBe('dark');
  });
});
