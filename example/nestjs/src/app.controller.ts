import { Controller, Get, Inject, Post, Body, Param, Redirect, ParseIntPipe } from "@nestjs/common";
import { UserService } from "./user.service.js";

const HTML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escapes a value for HTML text and quoted attributes. */
function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => HTML_ENTITIES[char]!);
}

@Controller()
export class AppController {
  public constructor(
    //
    @Inject(UserService)
    private readonly userService: UserService,
  ) {
    // Annoying prettier
  }

  @Get()
  public async getRoot(): Promise<string> {
    return this.renderUserList();
  }

  @Post()
  public async createUser(@Body("username") username: string): Promise<string> {
    await this.userService.create(username);
    return this.renderUserList();
  }

  @Post("delete/:id")
  @Redirect("/", 303)
  public async deleteUser(@Param("id", ParseIntPipe) id: number) {
    await this.userService.delete(id);
  }

  private async renderUserList(): Promise<string> {
    const users = await this.userService.findAll();
    const recycleBinUsers = await this.userService.findAllFromRecycleBin();
    const userRows = users
      .map(
        (user) =>
          `<tr>
            <td>${escapeHtml(user.id)}</td>
            <td>${escapeHtml(user.username)}</td>
            <td>${escapeHtml(user.status)}</td>
            <td>
              <form action="/delete/${escapeHtml(user.id)}" method="POST" style="display:inline;">
                <button type="submit" onclick="return confirm('Are you sure?')">Delete</button>
              </form>
            </td>
          </tr>`,
      )
      .join("");

    const recycleBinRows = recycleBinUsers
      .map(
        (user) =>
          `<tr>
            <td>${escapeHtml(user.id)}</td>
            <td>${escapeHtml(user.username)}</td>
            <td>${escapeHtml(user.status)}</td>
            <td>${escapeHtml(user.deletedAt?.toISOString())}</td>
          </tr>`,
      )
      .join("");

    return `
      <!DOCTYPE html>
      <html>
        <head>
          <title>Users List</title>
          <style>
            table { border-collapse: collapse; width: 100%; }
            th, td { border: 1px solid #ddd; padding: 8px; text-align: left; }
            th { background-color: #f2f2f2; }
            button { cursor: pointer; }
          </style>
        </head>
        <body>
          <h2>Create User</h2>
          <form action="/" method="POST">
            <label for="username">Username:</label>
            <input type="text" id="username" name="username" required>
            <button type="submit">Create</button>
          </form>
          <h1>Users</h1>
          <table>
            <thead>
              <tr>
                <th>ID</th>
                <th>Username</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              ${userRows}
            </tbody>
          </table>
          <h1>Recycle Bin</h1>
          <table>
            <thead>
              <tr>
                <th>ID</th>
                <th>Username</th>
                <th>Status</th>
                <th>Deleted At</th>
              </tr>
            </thead>
            <tbody>
              ${recycleBinRows}
            </tbody>
          </table>
          <hr />
        </body>
      </html>
    `;
  }
}
