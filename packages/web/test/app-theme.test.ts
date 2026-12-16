import {expect, test} from "bun:test";
import {appTheme} from "../src/app-host-client.ts";

test("new Apps default to dark, honor Cockpit preference and prefer an embedded host's live choice",()=>{
  expect(appTheme(undefined,null,true,false).resolved).toBe("dark");
  expect(appTheme(undefined,"light",true,true).resolved).toBe("light");
  expect(appTheme({getAttribute:()=>"light"},"dark",true,true).resolved).toBe("light");
  expect(appTheme(undefined,"system",true,false)).toEqual({mode:"system",resolved:"light"});
  expect(appTheme(undefined,null,false,false).resolved).toBe("light");
});
