import "./save.js";
import { initTabs } from "./tabs.js";
import { loadFormulaFromServer, initFormula, calc } from "./formula.js";
import { renderHistory } from "./history.js";

initTabs();
initFormula();
renderHistory();
calc();
loadFormulaFromServer();
