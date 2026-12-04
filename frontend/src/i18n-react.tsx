import {useSyncExternalStore} from 'react';
import {Globe} from 'lucide-react';
import {getLocale,setLocale,subscribeLocale,t,type Locale} from './i18n';

export function useLocale():Locale {return useSyncExternalStore(subscribeLocale,getLocale,getLocale);}
export function LanguageSwitcher(){
  const locale=useLocale();
  return <label className="language-switcher" title="Language / 语言"><Globe size={15}/><select aria-label={t('语言')} value={locale} onChange={event=>setLocale(event.target.value as Locale)}><option value="zh-CN">中文</option><option value="en">English</option></select></label>;
}
