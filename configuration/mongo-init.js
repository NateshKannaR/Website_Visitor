db.getSiblingDB('observatory').createUser({
  user: 'observatory',
  pwd: process.env.MONGO_APP_PASSWORD,
  roles: [{ role: 'readWrite', db: 'observatory' }],
});
