const app = require("./app");

const port = Number(process.env.PORT || 3001);

app.listen(port, () => {
  console.log(`Smart Irrigation server running at http://localhost:${port}`);
});
