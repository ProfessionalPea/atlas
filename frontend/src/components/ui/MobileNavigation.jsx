import { useEffect, useState } from "react";
import AtlasIcon from "./AtlasIcon.jsx";
import MobileSheet from "./MobileSheet.jsx";
import useMobileLayout from "../../lib/useMobileLayout.js";

const primary = ["playStore", "amazon", "summary", "collections"];
const shortLabels = { playStore: "Play Store", amazon: "Amazon", summary: "Trends", collections: "Collections" };

export default function MobileNavigation({ tabs, active, hrefs, onNavigate, onTeam, onHelp, isAdmin }) {
  const mobile = useMobileLayout();
  const [open, setOpen] = useState(false);
  useEffect(() => { setOpen(false); }, [active, mobile]);
  if (!mobile) return null;
  const main = primary.map(id => tabs.find(tab => tab.id === id)).filter(Boolean);
  const more = tabs.filter(tab => !primary.includes(tab.id));
  function icon(tab, size=22) {
    return tab.customIcon ? <tab.customIcon className="w-5 h-5 shrink-0"/> : <AtlasIcon name={tab.icon} size={size}/>;
  }
  function link(event, tab) {
    setOpen(false);
    onNavigate(event, tab.id, {scrollTop:true});
  }
  return <>
    <nav className="mobile-navigation" aria-label="Mobile navigation">
      {main.map(tab => <a key={tab.id} href={hrefs[tab.id]} onClick={event => link(event,tab)} aria-current={active === tab.id ? "page" : undefined}>
        <span className="mobile-nav-symbol">{icon(tab)}</span><span>{shortLabels[tab.id]}</span>
      </a>)}
      <button type="button" aria-expanded={open} aria-current={more.some(tab => tab.id === active) ? "page" : undefined} onClick={() => setOpen(true)}><span className="mobile-nav-symbol"><AtlasIcon name="list_alt" size={22}/></span><span>More</span></button>
    </nav>
    {open && <MobileSheet title="Workspace" onClose={() => setOpen(false)} className="mobile-more-sheet">
      {more.map(tab => <a key={tab.id} href={hrefs[tab.id]} onClick={event => link(event,tab)} aria-current={active === tab.id ? "page" : undefined}>{icon(tab)}<span>{tab.label}</span><AtlasIcon name="chevron_right" size={18}/></a>)}
      {isAdmin && <button type="button" onClick={() => {setOpen(false); onTeam();}}><AtlasIcon name="group" size={22}/><span>Team & Access</span><AtlasIcon name="chevron_right" size={18}/></button>}
      <button type="button" onClick={() => {setOpen(false);onHelp();}}><AtlasIcon name="help" size={22}/><span>Help & user guide</span><AtlasIcon name="chevron_right" size={18}/></button>
    </MobileSheet>}
  </>;
}
