// This non-secret setting is safe to pass to isolated test children.
export function fontEnvironment(env=process.env,platform=process.platform){
  if(env.AGENT_FONT_PATH)return {AGENT_FONT_PATH:env.AGENT_FONT_PATH};
  return platform==='win32'?{AGENT_FONT_PATH:'C:/Windows/Fonts/msyh.ttc'}:{};
}
