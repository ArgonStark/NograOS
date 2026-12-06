import { useEffect, useState } from "react";
import mission from "./media/rc9-walkthrough/mission.jpg?inline";
import graph from "./media/rc9-walkthrough/graph.jpg?inline";
import economic from "./media/rc9-walkthrough/economic.jpg?inline";

const scenes = [
  { title: "Mission Control", image: mission, description: "The installed Mission Control app opens a saved mission and reads the local supervisor." },
  { title: "Agent graph", image: graph, description: "The supervisor can inspect the guest disk. External data is disabled and the mission has a zero-tinybar budget." },
  { title: "Economic result", image: economic, description: "The guard approved a 39-byte document check. The tool quoted 6,600 tinybar within a 10,000-tinybar ceiling and spent zero." },
];

export default function RecordedGuest() {
  const [index, setIndex] = useState(scenes.length - 1);
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => {
      if (index === scenes.length - 1) setPlaying(false);
      else setIndex(index + 1);
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [index, playing]);

  const scene = scenes[index];
  return <section className="recorded-guest" aria-label="Recorded RC9 GNOME walkthrough">
    <div className="recorded-heading"><h2>Recorded RC9 GNOME walkthrough</h2>
      <button type="button" onClick={() => {
        if (!playing && index === scenes.length - 1) setIndex(0);
        setPlaying(!playing);
      }}>{playing ? "Pause walkthrough" : "Play walkthrough"}</button></div>
    <figure>
      <img width="1152" height="768" src={scene.image} alt={`Recorded GNOME desktop · ${scene.title}`} />
      <figcaption><strong>{scene.title}</strong><span>{scene.description}</span></figcaption>
    </figure>
    <div className="recorded-scenes" role="group" aria-label="Recorded screens">
      {scenes.map((item, i) => <button key={item.title} type="button" aria-pressed={i === index}
        onClick={() => { setPlaying(false); setIndex(i); }}>{item.title}</button>)}
    </div>
  </section>;
}
