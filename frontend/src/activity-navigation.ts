export type ActivityTab="results"|"process"|"issues";
export interface ActivityLocation {id?:string;tab:ActivityTab;assetId?:string;version?:string}
export function activityLocation(href:string):ActivityLocation {
  const params=new URL(href).searchParams;const tab=params.get("tab");
  return {...(params.get("activity")?{id:params.get("activity")!}:{}),tab:tab==="process"||tab==="issues"?tab:"results",
    ...(params.get("asset")?{assetId:params.get("asset")!}:{}),...(params.get("version")?{version:params.get("version")!}:{})};
}
export function activityUrl(href:string,location:ActivityLocation):string {
  const url=new URL(href);url.searchParams.set("view","activities");
  const pairs:Array<[string,string|undefined]>=[["activity",location.id],["tab",location.id?location.tab:undefined],["asset",location.id?location.assetId:undefined],["version",location.id?location.version:undefined]];
  for(const [key,value] of pairs) {
    if(value)url.searchParams.set(key,value);else url.searchParams.delete(key);
  }
  return url.href;
}
export function createActivityRequestGuard(){
  let serial=0;
  return {begin:()=>++serial,current:(token:number)=>token===serial,cancel:()=>{serial++;}};
}
