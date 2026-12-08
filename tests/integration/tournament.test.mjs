import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { request } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';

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
const within = (origin, path) => new URL(path, origin).href;

test('real organizer approves four synthetic entrants, publishes, initializes knockout, and guest reads the live route', async () => {
  const operator = await request.newContext({ baseURL: app, maxRedirects: 0 });
  const guest = await request.newContext({ baseURL: app, maxRedirects: 0 });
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
    const { data: participants } = await service.from('participants').select('id').eq('event_id',event.id).throwOnError();
    assert.equal(participants.length,4,'four participants persisted after approval');
    const {error: signInError} = await read.auth.signInWithPassword({email:owner.email,password});
    assert.equal(signInError,null);
    result(await read.from('competitions').update({status:'published'}).eq('id',comp.id).select('id').single(),'publish under real organizer authorization');
    const initialize = await operator.post('/api/events/'+event.id+'/initialize',{data:{participantIds:participants.map(p=>p.id)}});
    assert.ok(initialize.ok(),'initialize persisted bracket '+initialize.status());
    const {data: matches} = await service.from('matches').select('id,rounds(name),match_participants(participant_id)').eq('event_id',event.id).throwOnError();
    assert.deepEqual(matches.map(m=>m.rounds.name).sort(),['Final','Semi-Finals','Semi-Finals','Third Place'],'default knockout includes the bronze playoff');
    const semifinals=matches.filter(m=>m.rounds.name==='Semi-Finals');
    assert.deepEqual(semifinals.map(m=>m.match_participants.length),[2,2],'four entrants are paired across two concrete semifinals');
    assert.deepEqual(semifinals.flatMap(m=>m.match_participants.map(p=>p.participant_id)).sort(),participants.map(p=>p.id).sort(),'every accepted entrant is seeded exactly once');
    const live = await guest.get(within(app, '/live/'+slug+'/'+comp.id));
    assert.equal(live.status(),200,'signed-out public live document loads');
    // HTTP status does not prove hydrated public results or semifinal propagation.
  } finally {
    await guest.dispose();
    await operator.dispose();
  }
});
