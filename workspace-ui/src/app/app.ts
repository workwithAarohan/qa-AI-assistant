import {Component,inject,OnInit} from '@angular/core';
import {Router,RouterOutlet} from '@angular/router';
import {ThemeService} from './theme.service';
import {PENDING_INVITATION} from './invitation-token';
import {takeReturnTarget} from './login-return';
@Component({selector:'app-root',imports:[RouterOutlet],template:'<router-outlet />',styles:':host{display:block;min-height:100vh}'})
export class App implements OnInit{
 private readonly router=inject(Router);constructor(){inject(ThemeService);}
 ngOnInit(){
  if(location.pathname!=='/')return;
  try{
   if(sessionStorage.getItem(PENDING_INVITATION)){
    takeReturnTarget();
    void this.router.navigateByUrl('/accept-invitation',{replaceUrl:true});return;
   }
   const target=takeReturnTarget();
   if(target)void this.router.navigateByUrl(target,{replaceUrl:true});
  }catch{}
 }
}
