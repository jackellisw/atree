import "@fontsource/ibm-plex-sans/latin-400.css";
import "@fontsource/ibm-plex-sans/latin-500.css";
import "@fontsource/ibm-plex-sans/latin-600.css";
import "@xyflow/react/dist/style.css";
import "./styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { Home } from "./Home.js";

/** The server answers every page path with this page, so the path picks the view: /home lists every plan, the rest show this repo's. */
const page = window.location.pathname.replace(/\/+$/, "") === "/home" ? <Home /> : <App />;

createRoot(document.getElementById("root")!).render(<StrictMode>{page}</StrictMode>);
