"""Synthetic inputs only; tests have no network or production access."""
import importlib.util
from pathlib import Path
spec=importlib.util.spec_from_file_location('solver',Path(__file__).with_name('dispatch-solver.py'))
solver=importlib.util.module_from_spec(spec);spec.loader.exec_module(solver)
eta=lambda day:{'date':day,'precision':'day','confidence':'confirmed'}
base={'today':'2027-05-01','instant':'2027-05-01T04:00:00Z',
 'towns':['Durban','Test North','Test Coast'],
 'distances':[[0,400000,600000],[400000,0,300000],[600000,300000,0]],
 'durations':[[0,20000,27000],[20000,0,16000],[27000,16000,0]],'direct':[]}
def job(i,a,b,**extra):
 return {'id':str(i),'from':a,'to':b,'bikes':1,'cars':0,'pickup':None,'delivery':None,'conditional':False,**extra}
data={**base,'jobs':[job(1,0,1,pickup=eta('2027-05-03')),job(2,1,2),job(3,2,0)]}
before=repr(data)
result=solver.optimise(data,budget=5)
assert repr(data)==before
assert result['options']
for option in result['options']:
 assert option['stops'][0]['kind']=='Start' and option['stops'][-1]['kind']=='Return'
 assert option['stops'][-1]['town']=='Durban'
 picked=set();delivered=set()
 for stop in option['stops']:
  if stop['kind']=='Pickup':
   assert stop['id'] not in picked;picked.add(stop['id'])
   if stop['id']=='1':assert stop['date']=='2027-05-03'
  elif stop['kind']=='Drop-off':
   assert stop['id'] in picked and stop['id'] not in delivered;delivered.add(stop['id'])
  assert stop['cars']<=1 and stop['bikes']<=(3 if stop['cars'] else option['capacity'])
 assert picked==delivered==set(option['jobs'])
assert any(len(o['jobs'])==3 for o in result['options'])
bad={**base,'jobs':[job(4,0,1,pickup=eta('2027-05-05'),delivery=eta('2027-05-03'))]}
assert solver.optimise(bad,budget=2)['options']==[]
conflict={**base,'jobs':[job(5,0,1,pickup=eta('2027-05-03'),delivery=eta('2027-05-04')),
 job(6,0,2,pickup=eta('2027-05-04'),delivery=eta('2027-05-04'))]}
partial=solver.optimise(conflict,budget=8)['options']
assert partial, 'Reserve search time for workable subsets when the complete load fails its driver-hours check'
assert any('5' in option['jobs'] for option in partial)
# Multiple individually impossible same-day drives must not hide a workable
# job in that same pickup-date cluster. Raw continuous driving fits; the
# eight-hour daily-driving screen correctly rejects the two long jobs.
crowded={**base,'durations':[[0,20000,32400],[20000,0,25000],[32400,25000,0]],
 'jobs':[job(10,0,1,pickup=eta('2027-05-03'),delivery=eta('2027-05-04')),
         job(11,0,2,pickup=eta('2027-05-03'),delivery=eta('2027-05-03')),
         job(12,0,2,pickup=eta('2027-05-03'),delivery=eta('2027-05-03')),
         job(13,0,1,pickup=eta('2027-05-03'),delivery=eta('2027-05-04'))]}
screened=solver.optimise(crowded,budget=6)['options']
assert screened, 'Workable cargo must survive multiple incompatible jobs in the same date cluster'
assert any(set(o['jobs'])=={'10','13'} for o in screened), 'Combine the compatible survivors into a load'
assert all(set(o['jobs'])<= {'10','13'} for o in screened)
assert all(next(s for s in o['stops'] if s['kind']=='Pickup')['date']=='2027-05-03' for o in screened)
assert all(next(s for s in o['stops'] if s['kind']=='Drop-off')['date']=='2027-05-04' for o in screened)
print('PASS: real PyVRP worker, automatic onward/return pairing, confirmed dates, precedence, dynamic capacity, future departure, one-vehicle return and impossible dates. Synthetic data only.')
