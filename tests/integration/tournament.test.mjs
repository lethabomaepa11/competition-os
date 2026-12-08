import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { chromium, expect as playwrightExpect, request } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';

const expect = playwrightExpect.configure({timeout: 25000});
const app = process.env.TOURNAMENT_APP_URL;
const db = process.env.NEXT_PUBLIC_SUPABASE_URL;
assert.equal(app, 'http://127.0.0.1:3100', 'loopback app only');
assert.equal(db, 'http://127.0.0.1:54321', 'loopback Supabase only');
assert.ok(!process.env.E2E_TEST_MODE && !process.env.BREVO_API_KEY);
const service = createClient(db, process.env.TOURNAMENT_FIXTURE_SERVICE_KEY, { auth: { persistSession: false } });
const read = createClient(db, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, { auth: { persistSession: false } });
function result(reply, step) { assert.equal(reply.error, null, step + ': ' + reply.error?.message); return reply.data; }
const password = 'Fake-Fixture-Password-3715!';
const tag = randomUUID().slice(0, 8);
const viewportName = process.env.TOURNAMENT_VIEWPORT ?? 'desktop';
const viewports = {desktop: {width: 1440,height: 900}, narrow: {width: 390,height: 844}};
assert.ok(Object.hasOwn(viewports,viewportName),'known fixture viewport');
const within = (origin, path) => new URL(path, origin).href;

test('real organizer approves four synthetic entrants, publishes, initializes knockout, then confirms a semifinal score and signed-out public result', async () => {
  const operator = await request.newContext({ baseURL: app, maxRedirects: 0 });
  const guest = await request.newContext({ baseURL: app, maxRedirects: 0 });
  let browser;
  try {
    const user = async (name, account_type) => {
      const email = name.toLowerCase() + '-' + tag + '@example.test';
      const {user: account} = result(await service.auth.admin.createUser({email,password,email_confirm:true,user_metadata:{display_name:name,account_type}}),'create local user');
      result(await service.from('profiles').upsert({id:account.id,email,display_name:name,account_type}), 'upsert local profile');
      return {id:account.id,email};
    };
    const slug = 'knockout-' + tag;
    const owner = {email: 'owner-' + tag + '@example.test'};
    const signup = await operator.post('/api/auth/register',{data:{email:owner.email,password,displayName:'QA Operator',accountType:'operator',organizationName:slug,sendCredentials:false}});
    assert.equal(signup.status(),200,'sign up via the real organizer onboarding route');
    const org = result(await service.from('organizations').select('id').eq('slug',slug).single(),'onboarding created the organization');
    const comp = result(await service.from('competitions').insert({organization_id:org.id,name:'Disposable Knockout '+tag,visibility:'public',status:'draft'}).select().single(),'seed competition');
    const event = result(await service.from('events').insert({competition_id:comp.id,name:'Fixture knockout',participant_type:'individual',format:'single_elimination',max_participants:4,status:'open',registration_policy:'approval_required'}).select().single(),'seed event');
    result(await service.from('rule_sets').insert({event_id:event.id,name:'Fixture numeric scoring',rules:[{key:'scoring',value:'standard'}]}),'seed numeric scoring rule');
    for (const name of ['EntrantA','EntrantB','EntrantC','EntrantD']) {
      const member = await user(name, 'player');
      result(await service.from('competition_registrations').insert({competition_id:comp.id,member_id:member.id,registrant_type:'individual'}),'seed pending registration');
    }
    const login = await operator.post('/api/auth/login',{data:{email:owner.email,password}});
    assert.equal(login.status(),200,'real organizer login');
    assert.equal((await login.json()).nextPath, '/o/'+slug);
    const path = '/api/o/'+slug+'/registrations';
    const pending = await operator.get(path+'?status=pending');
    assert.equal(pending.status(),200,'organizer can list registrations');
    const {data:{items}} = await pending.json();
    assert.equal(items.length,4);
    for(const item of items){
      const approved = await operator.patch(path,{data:{registrationId:item.id,status:'approved'}});
      assert.ok(approved.ok(), 'registration approval '+approved.status());
    }
    const { data: participants } = await service.from('participants').select('id,display_name').eq('event_id',event.id).throwOnError();
    assert.equal(participants.length,4,'four participants persisted after approval');
    const {error: signInError} = await read.auth.signInWithPassword({email:owner.email,password});
    assert.equal(signInError,null);
    result(await read.from('competitions').update({status:'published'}).eq('id',comp.id).select('id').single(),'publish under real organizer authorization');
    const initialize = await operator.post('/api/events/'+event.id+'/initialize',{data:{participantIds:participants.map(p=>p.id)}});
    assert.ok(initialize.ok(),'initialize persisted bracket '+initialize.status());
    const {data: matches} = await service.from('matches').select('id,rounds(name),match_participants(participant_id,position)').eq('event_id',event.id).throwOnError();
    assert.deepEqual(matches.map(m=>m.rounds.name).sort(),['Final','Semi-Finals','Semi-Finals','Third Place'],'default knockout includes the bronze playoff');
    const semifinals=matches.filter(m=>m.rounds.name==='Semi-Finals');
    assert.deepEqual(semifinals.map(m=>m.match_participants.length),[2,2],'four entrants are paired across two concrete semifinals');
    assert.deepEqual(semifinals.flatMap(m=>m.match_participants.map(p=>p.participant_id)).sort(),participants.map(p=>p.id).sort(),'every accepted entrant is seeded exactly once');
    const live = await guest.get(within(app, '/live/'+slug+'/'+comp.id));
    assert.equal(live.status(),200,'signed-out public live document loads');

    // Do not reuse request cookies: the operator must sign in through the actual form.
    browser = await chromium.launch();
    const scoringContext = await browser.newContext({viewport:viewports[viewportName]});
    const publicContext = await browser.newContext({viewport:viewports[viewportName]});
    for (const context of [scoringContext, publicContext]) {
      await context.route('**/*', route => {
        const origin = new URL(route.request().url()).origin;
        return origin === app || origin === db ? route.continue() : route.abort();
      });
    }
    const page = await scoringContext.newPage();
    const semifinal = semifinals[0];
    const [winner, loser] = semifinal.match_participants
      .sort((a,b)=>a.position-b.position)
      .map(({participant_id})=>participants.find(p=>p.id===participant_id));
    const eventRoute = '/o/'+slug+'/competitions/'+comp.id+'/events/'+event.id;
    await page.goto(app+'/login?redirect='+encodeURIComponent(eventRoute));
    await page.getByLabel('Email address').fill(owner.email);
    await page.getByLabel('Password', {exact:true}).fill(password);
    await page.getByRole('button',{name:/sign in/i}).click();
    await expect(page).toHaveURL(app+eventRoute);
    const matchesTab = page.getByRole('tab',{name:/^Matches /});
    await matchesTab.click();
    const matchRow = page.locator(`tr[data-row-key="${semifinal.id}"]`);
    try {
      await expect(matchRow).toBeVisible();
      await expect(matchRow).toContainText(winner.display_name);
      await expect(matchRow).toContainText(loser.display_name);
      await matchRow.getByText('Score',{exact:true}).click({timeout:10000});
    } catch (error) {
      console.error('Synthetic scoring diagnose:', JSON.stringify({viewportName, tabs:await page.getByRole('tab').allTextContents(), rows:await page.getByRole('row').allTextContents(), notices:await page.getByRole('alert').allTextContents()}).slice(0,2200));
      throw error;
    }
    // The score control includes a decorative icon, so match its visible label.
    const scoreDialog = page.getByRole('dialog').filter({hasText:'Submit Result'});
    await expect(scoreDialog.getByText('Enter Match Result',{exact:true})).toBeVisible();
    const increase = name => scoreDialog.getByRole('button',{name:'Increase score for '+name,exact:true});
    try {
      await expect(increase(winner.display_name)).toBeVisible({timeout:15000});
    } catch (error) {
      console.error('Synthetic scoring dialog:', (await scoreDialog.innerText()).slice(0,800));
      throw error;
    }
    await increase(winner.display_name).click();
    await increase(winner.display_name).click();
    await increase(loser.display_name).click();
    await scoreDialog.getByRole('button',{name:'Submit Result'}).click();
    const confirm = page.getByRole('dialog').filter({hasText:'Finalize this result?'});
    await confirm.getByRole('button',{name:'Finalize',exact:true}).click();
    await expect(scoreDialog).toBeHidden();
    await expect(matchRow).toContainText(winner.display_name+': 2');
    await expect(matchRow).toContainText(loser.display_name+': 1');

    const scoreFor = (scores, id) => scores?.find(s=>(s.participantId??s.participant_id)===id)?.value;
    await expect.poll(async () => {
      const row = result(await service.from('matches').select('status,winner_id,scores').eq('id',semifinal.id).single(),'read persisted semifinal');
      return [row.status,row.winner_id,scoreFor(row.scores,winner.id),scoreFor(row.scores,loser.id)];
    }, {message:'the confirmed 2–1 score and winner persist in the database'}).toEqual(['completed',winner.id,2,1]);
    const final = matches.find(match=>match.rounds.name==='Final');
    const bronze = matches.find(match=>match.rounds.name==='Third Place');
    const positionLinks = async match => result(await service.from('match_participants').select('participant_id').eq('match_id',match.id),'read propagated entrant').map(p=>p.participant_id);
    await expect.poll(async()=>[await positionLinks(final),await positionLinks(bronze)],{message:'the winner advances to the final and the loser to bronze'}).toEqual([[winner.id],[loser.id]]);

    await page.reload();
    await matchesTab.click();
    await expect(matchRow).toContainText(winner.display_name+': 2');
    await expect(matchRow).toContainText(loser.display_name+': 1');

    const publicPage = await publicContext.newPage();
    await publicPage.goto(within(app,'/live/'+slug+'/'+comp.id));
    await expect(publicPage.getByText('Recent Results',{exact:true})).toBeVisible();
    const publicResult = publicPage.getByRole('row').filter({hasText:winner.display_name+': 2'}).filter({hasText:loser.display_name+': 1'});
    await expect(publicResult.getByRole('cell',{name:winner.display_name,exact:true})).toBeVisible();
    await expect(publicPage.getByRole('button').filter({hasText:/^(score|resume|submit result|undo)$/i})).toHaveCount(0);

    const otherSemi = page.locator(`tr[data-row-key="${semifinals[1].id}"]`);
    await expect(otherSemi.getByText('Score',{exact:true})).toBeVisible();
    const membership = result(await service.from('organization_members').select('id').eq('organization_id',org.id).eq('role','owner').single(),'find synthetic organizer membership');
    result(await service.from('organization_members').update({role:'member'}).eq('id',membership.id).select('id').single(),'change the disposable organizer role');
    const permissionRecheck = page.waitForResponse(res => new URL(res.url()).pathname === '/api/org_members/crud/GetWhere');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    assert.ok((await permissionRecheck).ok(),'focusing the open page rechecks membership');
    await expect(otherSemi.getByText('Score',{exact:true})).toHaveCount(0);
    await expect(matchRow).toContainText(winner.display_name+': 2');
  } finally {
    await browser?.close();
    await guest.dispose();
    await operator.dispose();
  }
});
