import {defineConfig} from '@playwright/test';
export default defineConfig({
  testDir:'test/browser',workers:1,fullyParallel:false,timeout:60000,
  use:{baseURL:'http://127.0.0.1:4176',headless:true,actionTimeout:15000,launchOptions:{executablePath:process.env.PLAYWRIGHT_CHROME||(process.platform==='win32'?'C:/Program Files/Google/Chrome/Application/chrome.exe':undefined)},trace:'retain-on-failure',screenshot:'only-on-failure'},
  webServer:{command:'npm run preview',url:'http://127.0.0.1:4176/frank-n-hotel-admin.html',reuseExistingServer:!process.env.CI,timeout:60000}
});
