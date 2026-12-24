/**
 * The files by which the phones learn that links to a chat on this site belong to our apps (#1577),
 * so a tap in a letter opens the app and not a browser. Only /my/chat/ — password reset and email
 * confirmation stay in the browser. express.static skips dot folders, hence routes.
 */
const router = require('express').Router();

router.get(['/.well-known/apple-app-site-association', '/apple-app-site-association'], (req, res) => {
  res.json({
    applinks: {
      details: [{ appIDs: ['PM5QM5PWN4.ai.lovetta.app'], components: [{ '/': '/my/chat/*' }] }],
    },
  });
});

router.get('/.well-known/assetlinks.json', (req, res) => {
  res.json([{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app',
      package_name: 'ai.lovetta.app',
      // The key Google Play signs the store build with (public fingerprint).
      sha256_cert_fingerprints: ['EA:C8:F5:EB:42:6F:22:00:C4:2D:C3:34:19:26:6F:BF:DA:5E:BE:71:DA:99:B9:6F:4B:BA:B6:43:A6:E1:36:4A'],
    },
  }]);
});

module.exports = router;
