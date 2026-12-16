import {Component,inject,OnInit} from '@angular/core';
import {Router,RouterOutlet} from '@angular/router';
import {ThemeService} from './theme.service';
import {PENDING_INVITATION} from './invitation-token';
@Component({selector:'app-root',imports:[RouterOutlet],template:'<router-outlet />',styles:':host{display:block;min-height:100vh}'})
export class App implements OnInit{
 private readonly router=inject(Router);constructor(){inject(ThemeService);}
 ngOnInit(){try{if(sessionStorage.getItem(PENDING_INVITATION)&&location.pathname!=='/accept-invitation'){void this.router.navigateByUrl('/accept-invitation',{replaceUrl:true});return;}const target=sessionStorage.getItem('aegis.returnTo');if(location.pathname==='/'&&target&&(target.startsWith('/workspace/')||target.startsWith('/console'))){sessionStorage.removeItem('aegis.returnTo');void this.router.navigateByUrl(target,{replaceUrl:true});}}catch{}}
}
