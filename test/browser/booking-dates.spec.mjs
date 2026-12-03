import {test,expect} from '@playwright/test';

const stays=[
  {checkIn:'2026-12-15',checkOut:'2026-12-17',minimum:'2026-12-16',arrival:'15 Dec 2026',departure:'17 Dec 2026',nights:2},
  {checkIn:'2027-03-14',checkOut:'2027-03-15',minimum:'2027-03-15',arrival:'14 Mar 2027',departure:'15 Mar 2027',nights:1},
  {checkIn:'2027-11-07',checkOut:'2027-11-08',minimum:'2027-11-08',arrival:'07 Nov 2027',departure:'08 Nov 2027',nights:1},
  {checkIn:'2026-12-31',checkOut:'2027-01-02',minimum:'2027-01-01',arrival:'31 Dec 2026',departure:'02 Jan 2027',nights:2},
  {checkIn:'2028-02-28',checkOut:'2028-03-01',minimum:'2028-02-29',arrival:'28 Feb 2028',departure:'01 Mar 2028',nights:2},
];

for(const timezoneId of ['America/New_York','Africa/Lagos','UTC','Pacific/Kiritimati']){
  test.describe(timezoneId,()=>{
    test.use({timezoneId});
    test('selected calendar dates survive the booking summary and checkout minimum',async({page,baseURL})=>{
      const origin=new URL(baseURL).origin;
      // Read the isolated catalogue only; never submit a booking or call external services.
      await page.route('**/*',route=>{
        const request=route.request();
        if(new URL(request.url()).origin!==origin)return route.abort();
        if(request.method()!=='GET'&&request.method()!=='HEAD'&&!(request.method()==='POST'&&new URL(request.url()).pathname==='/api'&&request.postDataJSON().action==='catalog'))return route.abort();
        return route.continue();
      });
      await page.goto('/');
      await expect(page.locator('input[name="suite"][value="Standard Room"]')).toHaveAttribute('data-room-id',/.+/);
      for(const stay of stays){
        await page.locator('#bk-checkin').fill(stay.checkIn);
        await page.locator('#bk-checkout').fill(stay.checkOut);
        await expect(page.locator('#bk-checkout')).toHaveAttribute('min',stay.minimum);
        await page.locator('#bk-p1').getByRole('button',{name:/SELECT YOUR SUITE/}).click();
        await page.locator('.suite-radio-lbl').filter({hasText:'Standard Room'}).click();
        await page.locator('#bk-p2').getByRole('button',{name:/GUEST DETAILS/}).click();
        await expect(page.locator('#sum-cin')).toHaveText(stay.arrival);
        await expect(page.locator('#sum-cout')).toHaveText(stay.departure);
        await expect(page.locator('#sum-nights')).toHaveText(stay.nights+' '+(stay.nights===1?'night':'nights'));
        await expect(page.locator('#bk-checkin')).toHaveValue(stay.checkIn);
        await expect(page.locator('#bk-checkout')).toHaveValue(stay.checkOut);
        await page.locator('#bk-p3').getByRole('button',{name:/BACK/}).click();
        await page.locator('#bk-p2').getByRole('button',{name:/BACK/}).click();
      }
    });
  });
}
