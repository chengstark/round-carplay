import importlib.util
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

spec=importlib.util.spec_from_file_location('recording',Path(__file__).with_name('recording.py'))
recording=importlib.util.module_from_spec(spec);spec.loader.exec_module(recording)


class ReplayTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name);self.source=self.root/'session';self.source.mkdir()
        (self.source/'private/frames').mkdir(parents=True)
        (self.source/'metadata.json').write_text(json.dumps({'id':'test','boots':['a','b'],'offsets':{'private-path':123}}))

    def write(self,events):
        (self.source/'events.jsonl').write_text(''.join(json.dumps(e)+'\n' for e in events)+'{"partial":')

    def row(self,mono,source='browser',event='ui.state',detail=None,boot='a',**extra):
        return {'monoMs':mono,'wallMs':10000+mono,'boot':boot,'source':source,'event':event,'detail':detail or {},**extra}

    def test_replay_orders_late_events_and_reboots_and_deduplicates_upload_retries(self):
        self.write([self.row(300,id='last'),self.row(100,id='first'),self.row(200,detail={'clientEventId':'one'}),
            self.row(200,detail={'clientEventId':'one'}),self.row(20,boot='b')])
        data=recording.replay_data(self.source)
        self.assertEqual([r['monoMs'] for r in data['events']],[100,200,300,20])
        self.assertEqual([r['atMs'] for r in data['events']],[0,100,200,1200])
        self.assertNotIn('offsets',data['metadata'])

    def test_export_keeps_raw_hci_private_and_omits_sensitive_stale_and_unsafe_frames(self):
        events=[self.row(0)]
        for n,at in enumerate([100,5000,10000,20000],1):
            name=f'frame-{n:08d}.png';(self.source/'private/frames'/name).write_bytes(b'PNG-example')
            events.append(self.row(at,'screen','frame',{'file':name,'safe':n!=3}))
        events.append(self.row(4500,detail={'privateUi':True}))
        events.append(self.row(15000,'screen','frame',{'file':'../../secret','safe':True}))
        (self.source/'private/hci.btsnoop').write_text('PRIVATE LINK KEYS')
        self.write(events)
        template=Path(__file__).with_name('recording-replay.html').read_text()
        artifact=recording.export_recording(self.source,self.root/'exports',template)
        with tarfile.open(artifact) as archive:
            names=archive.getnames()
            self.assertIn('frames/frame-00000001.png',names)
            self.assertIn('frames/frame-00000004.png',names)
            self.assertNotIn('frames/frame-00000002.png',names)
            self.assertNotIn('frames/frame-00000003.png',names)
            self.assertFalse(any('private' in n or 'btsnoop' in n or '..' in n for n in names))

    def test_journal_and_application_boot_id_formats_share_one_timeline(self):
        boot='87d31772-f38d-4bae-9f1f-d5dc6e0c9248'
        (self.source/'metadata.json').write_text(json.dumps({'boots':[boot]}))
        self.write([self.row(300,boot=boot),self.row(100,'journal',boot=boot.replace('-',''))])
        events=list(recording.replay_events(self.source))
        self.assertEqual([e['boot'] for e in events],[boot,boot])
        self.assertEqual([e['atMs'] for e in events],[0,200])

    def test_offline_html_embeds_json_without_allowing_log_text_to_close_script(self):
        text='</script><img src=x onerror=alert(1)>& hello'
        self.write([self.row(0,detail={'message':text})])
        artifact=recording.export_recording(self.source,self.root/'exports',Path(__file__).with_name('recording-replay.html').read_text())
        with tarfile.open(artifact) as archive:
            html=archive.extractfile('replay.html').read().decode()
        embedded=html.split('id="recording-data">',1)[1].split('</script>',1)[0]
        self.assertNotIn('</script>',embedded)
        self.assertEqual(json.loads(embedded)['events'][0]['detail']['message'],text)

    def test_redactor_masks_credentials_in_structured_and_native_logs(self):
        redactor=recording.Redactor();redactor.secrets={'our-wifi-secret','url-private-token'}
        text='PSK our-wifi-secret https://localhost/ws?token=url-private-token link key: 00112233445566778899aabbccddeeff'
        clean=redactor.clean({'password':'our-wifi-secret','nested':{'token':'url-private-token'},'message':text})
        encoded=json.dumps(clean)
        self.assertNotIn('our-wifi-secret',encoded);self.assertNotIn('url-private-token',encoded)
        self.assertNotIn('00112233445566778899aabbccddeeff',encoded)

    def test_retention_prunes_old_closed_data_without_deleting_protected_exports(self):
        (self.root/'old').mkdir();(self.root/'old/file').write_bytes(b'x'*100)
        (self.root/'exports').mkdir();(self.root/'exports/file').write_bytes(b'x'*100)
        recording.prune(self.root,50,protected=['session','exports'])
        self.assertFalse((self.root/'old').exists());self.assertTrue((self.root/'exports/file').exists())


if __name__=='__main__':unittest.main()
