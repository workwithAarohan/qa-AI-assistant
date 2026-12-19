import { inject } from '@angular/core';
import { HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { catchError, throwError } from 'rxjs';
import { WorkspaceCatalog } from './workspace-catalog';

export const sessionExpiryInterceptor: HttpInterceptorFn = (request, next) => {
  const url = new URL(request.url, location.origin);
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return next(request);
  const catalog = inject(WorkspaceCatalog);
  const session = catalog.session();
  return next(request).pipe(catchError(error => {
    if (error instanceof HttpErrorResponse && error.status === 401 && catalog.session() === session) {
      catalog.expireSession();
    }
    // Never replay a failed mutation or navigate away before the user chooses to sign in.
    return throwError(() => error);
  }));
};
